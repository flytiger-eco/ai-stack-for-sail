---
sidebar_position: 9
title: Qwen3.8-2.4T-A95B
description: 使用 RBG 在 PPU 上部署 Qwen3.8-2.4T-A95B，支持聚合和 PD 分离两种模式。
---

# Qwen3.8-2.4T-A95B

本指南使用 [RoleBasedGroup (RBG)](./rbg.md) 和 SGLang 在 PPU 节点上部署 Qwen3.8-2.4T-A95B。

| 拓扑 | 角色 | 入口 | PPU |
| --- | --- | --- | --- |
| 聚合 | `sglang`（LWP 大小 2） | SGLang HTTP 端口 `30000` | 16（2 个节点） |
| PD 分离 (1P1D) | `prefill` (LWP 2), `decode` (LWP 2), `router` | sgl-router HTTP 端口 `30002` | 32（4 个节点） |

这些示例使用命名空间 `ppu`、PVC `model-pvc` 和模型路径 `/mnt/models/qwen3.8-2.4t-a95b`。请根据你的环境替换这些值。

## 1. 前置条件

- **Kubernetes 集群**：Kubernetes 1.24 或更高版本，并可使用 `kubectl` 访问集群。
- **RBG**：已安装 RBG，并使用 `workloads.x-k8s.io/v1alpha2` API：

  ```bash
  kubectl get crd rolebasedgroups.workloads.x-k8s.io
  ```

- **PPU 设备**：节点上有足够的 PPU 资源可用。聚合拓扑通过 `leaderWorkerPattern` 使用 2 个 Pod，每个 Pod 配备 8 PPU (TP16)，PD 1P1D 拓扑的预填充和解码各使用 2 个 Pod，每个 Pod 配备 8 PPU。如果 PPU 节点设置了标签或污点，请相应添加 `nodeSelector` 或 `tolerations`。
- **模型 PVC**：名为 `model-pvc` 的 PersistentVolumeClaim 必须在模型下载期间可写，并可被所有服务 Pod 读取。多节点或 PD 部署必须使用 ReadWriteMany 或等效的共享存储。PVC 容量必须能够容纳完整的模型权重。
- **RDMA 和宿主机网络（PD 分离）**：预填充和解码节点必须提供 RDMA 设备，并且集群必须公开 `rdma/hca` 资源。RDMA 工作负载使用 `hostNetwork: true`；本指南使用固定宿主机端口：
  - 聚合：HTTP `30000`，分布式 `29500`
  - 预填充：HTTP `30000`、bootstrap `30001`、分布式 `29500`、KV 事件 `5557`
  - 解码：HTTP `30000`，分布式 `29500`，KV 事件 `5558`
  - 路由器：HTTP `30002`
  确保目标节点上的端口空闲，并避免与其他工作负载重叠。相同角色 Pod 在单 Pod 角色上使用 `podAntiAffinity`，因此副本不会在一个节点上绑定相同的宿主机端口。对于多节点 LWP 角色，每个 Pod 请求 8 个 PPU，因此会占用独立节点。
- **容器镜像**：服务 Pod 可以拉取以下镜像或其镜像副本，路由器可以拉取 `lmsysorg/sgl-router:v0.1.0`。如果镜像位于私有镜像仓库中，请创建一个镜像拉取密钥并将 `imagePullSecrets` 添加到 Pod 模板中。

  ```text
  pkg.flytiger-eco.com/docker_release/llm:sdk2.2.0-pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.17-py312-20261001
  ```

SGLang 镜像通过 `/server_info` 暴露 `disaggregation_mode` 和 `disaggregation_bootstrap_port`；sgl-router 读取这些字段以区分预填充和解码并找到 bootstrap 端口。

- 该模型约为 1.27 TB（213 个 safetensors 分片）。为了加快加载，可使用 `RoleBasedGroupWarmup` 将模型复制到节点本地 NVMe，并将 `--model-path` 指向本地路径；本指南直接挂载共享 PVC。
- 使用 `--weight-loader-prefetch-num-threads=1` 和 mmap；经过验证的部署在 PPU 上未使用多线程加载或 `fastsafetensors`。

创建专用命名空间：

```bash
kubectl create namespace ppu
```

## 2. 将模型下载到 PVC

确认 PVC 存在并且已绑定：

```bash
kubectl get pvc model-pvc -n ppu
```

以下 Job 使用 ModelScope 将模型直接下载到 PVC。如果交付清单中的模型 ID 或修订版本不同，请替换示例中的值。

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: model-pull-qwen38
  namespace: ppu
spec:
  backoffLimit: 0
  template:
    spec:
      restartPolicy: Never
      containers:
      - name: downloader
        image: modelscope-registry.cn-hangzhou.cr.aliyuncs.com/modelscope-repo/modelscope:ubuntu22.04-py311-torch2.3.1-1.33.0
        command:
        - sh
        - -c
        args:
        - |-
          set -eu
          modelscope download \
            --model "T-HEAD/Qwen3.8-2.4T-A95B-FP8-MoE-Quant-W-MXFP4-A-MXFP4-Dense-Quant-W-FP8-PerChannel-A-FP8-PerToken" \
            --local_dir /mnt/models/qwen3.8-2.4t-a95b \
            --max-workers 8
          ls -la /mnt/models/qwen3.8-2.4t-a95b
        volumeMounts:
        - name: model-storage
          mountPath: /mnt/models
      volumes:
      - name: model-storage
        persistentVolumeClaim:
          claimName: model-pvc
```

运行并验证 Job：

```bash
kubectl apply -f model-pull-job.yaml
kubectl wait --for=condition=complete job/model-pull-qwen38 -n ppu --timeout=7200s
kubectl logs job/model-pull-qwen38 -n ppu
kubectl delete job model-pull-qwen38 -n ppu
```

如果权重已存储在对象存储或宿主机文件系统中，请使用现有机制将它们同步到 PVC 上的 `/mnt/models/qwen3.8-2.4t-a95b`，无需再使用此 Job。

## 3. 部署推理服务

先使用聚合拓扑验证 Qwen3.8-2.4T-A95B、镜像、PPU 插件和 PVC。需要独立扩缩预填充和解码时，再部署 PD 分离拓扑。

### 3.1 聚合部署

在聚合拓扑中，`leaderWorkerPattern` 组成一个跨 2 个节点、使用 16 PPU 的实例（TP16）。在此拓扑中，预填充和解码角色共享一个引擎。

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: qwen38-24t-a95b-agg
  namespace: ppu
spec:
  roles:
  - name: sglang
    replicas: 1
    leaderWorkerPattern:
      size: 2
      sharedServiceSelection: LeaderOnly
      template:
        metadata:
          labels:
            app: sglang-inference
            role: sglang
            model: qwen3.8-2.4t-a95b
            deployment-type: standalone
        spec:
          hostNetwork: true
          dnsPolicy: ClusterFirstWithHostNet
          containers:
          - name: sglang
            image: pkg.flytiger-eco.com/docker_release/llm:sdk2.2.0-pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.17-py312-20261001
            imagePullPolicy: IfNotPresent
            command:
            - sh
            - -c
            - |-
              set -e
              CACHE_DIR="/mnt/cache/qwen3.8-2.4t-a95b/agg/lwp-${RBG_LWP_WORKER_INDEX}/deepgemm"
              mkdir -p "${CACHE_DIR}"
              export SGLANG_DG_CACHE_DIR="${CACHE_DIR}"
              export DG_JIT_CACHE_DIR="${CACHE_DIR}"
              export DG_CACHE_DIR="${CACHE_DIR}"
              exec python3 -m sglang.launch_server \
                --host=0.0.0.0 \
                --port=30000 \
                --dist-init-addr="${RBG_LWP_LEADER_ADDRESS}:29500" \
                --nnodes="${RBG_LWP_GROUP_SIZE}" \
                --node-rank="${RBG_LWP_WORKER_INDEX}" \
                --disable-radix-cache \
                --trust-remote-code \
                --model-path=/mnt/models/qwen3.8-2.4t-a95b \
                --served-model-name=qwen3.8-2.4t-a95b \
                --tp-size=16 \
                --mem-fraction-static=0.9 \
                --page-size=64 \
                --attention-backend=fa3 \
                --disable-shared-experts-fusion \
                --disable-custom-all-reduce \
                --cuda-graph-backend-prefill=disabled \
                --moe-dense-tp-size=1 \
                --stream-interval=128 \
                --max-running-requests=64 \
                --max-mamba-cache-size=68 \
                --reasoning-parser=qwen3 \
                --weight-loader-prefetch-checkpoints \
                --weight-loader-prefetch-num-threads=1 \
                --speculative-algorithm=NEXTN \
                --speculative-num-steps=3 \
                --speculative-eagle-topk=1 \
                --speculative-num-draft-tokens=4 \
                --mamba-radix-cache-strategy=extra_buffer \
                --watchdog-timeout=3600 \
                --dist-timeout=3600
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: HGGC_EMBEDDED_COPY_THRESHOLD
              value: '0x10000'
            - name: SGLANG_ALLOW_OVERWRITE_LONGER_CONTEXT_LEN
              value: '1'
            - name: SGLANG_LOG_FORWARD_ITERS
              value: '1'
            - name: NCCL_SOCKET_IFNAME
              value: eth0
            - name: GLOO_SOCKET_IFNAME
              value: eth0
            - name: TP_SOCKET_IFNAME
              value: eth0
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: NCCL_MNNVL_ENABLE
              value: '1'
            - name: NCCL_CUMEM_ENABLE
              value: '1'
            ports:
            - name: http
              containerPort: 30000
              protocol: TCP
              hostPort: 30000
            - name: dist
              containerPort: 29500
              protocol: TCP
              hostPort: 29500
            resources:
              requests:
                cpu: '160'
                memory: 900Gi
                t-head.cn/ppu: '8'
              limits:
                cpu: '240'
                memory: 2250Gi
                t-head.cn/ppu: '8'
            readinessProbe:
              httpGet:
                path: /health
                port: 30000
              periodSeconds: 10
              failureThreshold: 60
            volumeMounts:
            - name: models
              mountPath: /mnt/models
            - name: cache
              mountPath: /mnt/cache
            - name: dshm
              mountPath: /dev/shm
          volumes:
          - name: models
            persistentVolumeClaim:
              claimName: model-pvc
          - name: cache
            emptyDir:
              medium: Memory
              sizeLimit: 32Gi
          - name: dshm
            emptyDir:
              medium: Memory
              sizeLimit: 64Gi
      restartPolicyConfig:
        type: RecreateRoleInstanceOnPodRestart

```

将清单保存为 `agg.yaml` 并部署：

```bash
kubectl apply --server-side -f agg.yaml
kubectl wait --for=condition=Ready \
  rbg/qwen38-24t-a95b-agg \
  -n ppu --timeout=7200s
```

### 3.2 使用 SGLang Router 部署 PD 分离服务

在 PD 分离拓扑中，预填充和解码是独立的 2 节点 `leaderWorkerPattern` 角色。预填充使用 TP16 和 `fa3`；解码使用 TP16 + DP16 + EP16。sgl-router 通过带有静态 `--worker-urls` 的 RBG 无头 Service DNS 连接到预填充和解码 Leader Pod。

关键配置说明：

- **预填充 bootstrap 端口**：明确设置 `--disaggregation-bootstrap-port=30001`；否则 SGLang 使用 8998，路由器与 30001 端口握手时会失败，并报 `Connection refused`。
- **解码内存比例**：使用 `--mem-fraction-static=0.9`；0.8 或 0.85 会导致 DP/EP 模式下没有可用于 KV 缓存的 GPU 内存。
- **加载线程**：将 `--weight-loader-prefetch-num-threads=1` 与 mmap 一起使用；不要在 PPU 上启用多线程加载或 `fastsafetensors`。
- **多节点初始化**：`--dist-init-addr`、`--nnodes` 和 `--node-rank` 使用 `RBG_LWP_LEADER_ADDRESS`、`RBG_LWP_GROUP_SIZE` 和 `RBG_LWP_WORKER_INDEX`。
- **路由器使用 Leader Pod DNS 名称**：`--worker-urls` 通过 RBG 无头 Service 指向预填充 Leader Pod（`<rbg>-prefill-0-0`）和解码 Leader Pod（`<rbg>-decode-0-0`），因此 sgl-router 不会路由到 worker Pod。如果更改 RBG 名称、角色名称或副本数，请更新 URL 列表。
- **KV 事件**通过 `--kv-events-config` 启用，供 sgl-router 的 `cache_aware` 策略使用。

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: qwen38-24t-a95b-pd
  namespace: ppu
spec:
  roles:
  - name: prefill
    replicas: 1
    leaderWorkerPattern:
      size: 2
      sharedServiceSelection: LeaderOnly
      template:
        metadata:
          labels:
            app: sglang-inference
            role: prefill
            model: qwen3.8-2.4t-a95b
            deployment-type: pd-1p1d-prefill
        spec:
          hostNetwork: true
          dnsPolicy: ClusterFirstWithHostNet
          containers:
          - name: sglang
            image: pkg.flytiger-eco.com/docker_release/llm:sdk2.2.0-pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.17-py312-20261001
            imagePullPolicy: IfNotPresent
            command:
            - sh
            - -c
            - |-
              set -e
              CACHE_DIR="/mnt/cache/qwen3.8-2.4t-a95b/pd-prefill/lwp-${RBG_LWP_WORKER_INDEX}/deepgemm"
              mkdir -p "${CACHE_DIR}"
              export SGLANG_DG_CACHE_DIR="${CACHE_DIR}"
              export DG_JIT_CACHE_DIR="${CACHE_DIR}"
              export DG_CACHE_DIR="${CACHE_DIR}"
              exec python3 -m sglang.launch_server \
                --host=0.0.0.0 \
                --port=30000 \
                --dist-init-addr="${RBG_LWP_LEADER_ADDRESS}:29500" \
                --nnodes="${RBG_LWP_GROUP_SIZE}" \
                --node-rank="${RBG_LWP_WORKER_INDEX}" \
                --disable-radix-cache \
                --trust-remote-code \
                --model-path=/mnt/models/qwen3.8-2.4t-a95b \
                --served-model-name=qwen3.8-2.4t-a95b \
                --tp-size=16 \
                --mem-fraction-static=0.85 \
                --page-size=64 \
                --attention-backend=fa3 \
                --disable-shared-experts-fusion \
                --disable-custom-all-reduce \
                --cuda-graph-backend-prefill=disabled \
                --moe-dense-tp-size=1 \
                --stream-interval=128 \
                --max-running-requests=64 \
                --max-mamba-cache-size=68 \
                --reasoning-parser=qwen3 \
                --weight-loader-prefetch-checkpoints \
                --weight-loader-prefetch-num-threads=1 \
                --mamba-radix-cache-strategy=extra_buffer \
                --watchdog-timeout=3600 \
                --dist-timeout=3600 \
                --disaggregation-mode=prefill \
                --disaggregation-transfer-backend=mooncake \
                --disaggregation-bootstrap-port=30001 \
                --disaggregation-ib-device=mlx5_bond_0,mlx5_bond_1,mlx5_bond_2,mlx5_bond_3 \
                --kv-events-config='{"publisher":"zmq","endpoint":"tcp://*:5557","topic":"kv"}'
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: HGGC_EMBEDDED_COPY_THRESHOLD
              value: '0x10000'
            - name: SGLANG_ALLOW_OVERWRITE_LONGER_CONTEXT_LEN
              value: '1'
            - name: SGLANG_LOG_FORWARD_ITERS
              value: '1'
            - name: NCCL_SOCKET_IFNAME
              value: eth0
            - name: GLOO_SOCKET_IFNAME
              value: eth0
            - name: TP_SOCKET_IFNAME
              value: eth0
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: NCCL_MNNVL_ENABLE
              value: '1'
            - name: NCCL_CUMEM_ENABLE
              value: '1'
            - name: MC_LOG_LEVEL
              value: WARN
            - name: MC_NUM_QP_PER_EP
              value: '4'
            ports:
            - name: http
              containerPort: 30000
              protocol: TCP
              hostPort: 30000
            - name: bootstrap
              containerPort: 30001
              protocol: TCP
              hostPort: 30001
            - name: dist
              containerPort: 29500
              protocol: TCP
              hostPort: 29500
            - name: kv-events
              containerPort: 5557
              protocol: TCP
              hostPort: 5557
            resources:
              requests:
                cpu: '160'
                memory: 900Gi
                t-head.cn/ppu: '8'
                rdma/hca: '1'
              limits:
                cpu: '240'
                memory: 1200Gi
                t-head.cn/ppu: '8'
                rdma/hca: '1'
            readinessProbe:
              httpGet:
                path: /health
                port: 30000
              periodSeconds: 10
              failureThreshold: 60
            volumeMounts:
            - name: models
              mountPath: /mnt/models
            - name: cache
              mountPath: /mnt/cache
            - name: dshm
              mountPath: /dev/shm
          volumes:
          - name: models
            persistentVolumeClaim:
              claimName: model-pvc
          - name: cache
            emptyDir:
              medium: Memory
              sizeLimit: 32Gi
          - name: dshm
            emptyDir:
              medium: Memory
              sizeLimit: 64Gi
      restartPolicyConfig:
        type: RecreateRoleInstanceOnPodRestart
  - name: decode
    replicas: 1
    leaderWorkerPattern:
      size: 2
      sharedServiceSelection: LeaderOnly
      template:
        metadata:
          labels:
            app: sglang-inference
            role: decode
            model: qwen3.8-2.4t-a95b
            deployment-type: pd-1p1d-decode
        spec:
          hostNetwork: true
          dnsPolicy: ClusterFirstWithHostNet
          containers:
          - name: sglang
            image: pkg.flytiger-eco.com/docker_release/llm:sdk2.2.0-pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.17-py312-20261001
            imagePullPolicy: IfNotPresent
            command:
            - sh
            - -c
            - |-
              set -e
              CACHE_DIR="/mnt/cache/qwen3.8-2.4t-a95b/pd-decode/lwp-${RBG_LWP_WORKER_INDEX}/deepgemm"
              mkdir -p "${CACHE_DIR}"
              export SGLANG_DG_CACHE_DIR="${CACHE_DIR}"
              export DG_JIT_CACHE_DIR="${CACHE_DIR}"
              export DG_CACHE_DIR="${CACHE_DIR}"
              exec python3 -m sglang.launch_server \
                --host=0.0.0.0 \
                --port=30000 \
                --dist-init-addr="${RBG_LWP_LEADER_ADDRESS}:29500" \
                --nnodes="${RBG_LWP_GROUP_SIZE}" \
                --node-rank="${RBG_LWP_WORKER_INDEX}" \
                --disable-radix-cache \
                --trust-remote-code \
                --model-path=/mnt/models/qwen3.8-2.4t-a95b \
                --served-model-name=qwen3.8-2.4t-a95b \
                --tp-size=16 \
                --dp-size=16 \
                --enable-dp-attention \
                --ep-size=16 \
                --moe-a2a-backend=deepep \
                --deepep-mode=auto \
                --moe-runner-backend=deep_gemm \
                --mem-fraction-static=0.9 \
                --page-size=64 \
                --attention-backend=fa3 \
                --disable-shared-experts-fusion \
                --disable-custom-all-reduce \
                --cuda-graph-backend-prefill=disabled \
                --moe-dense-tp-size=1 \
                --chunked-prefill-size=8192 \
                --stream-interval=128 \
                --max-running-requests=64 \
                --max-mamba-cache-size=68 \
                --cuda-graph-max-bs-decode=20 \
                --reasoning-parser=qwen3 \
                --weight-loader-prefetch-checkpoints \
                --weight-loader-prefetch-num-threads=1 \
                --mamba-radix-cache-strategy=extra_buffer \
                --watchdog-timeout=3600 \
                --dist-timeout=3600 \
                --disaggregation-mode=decode \
                --disaggregation-transfer-backend=mooncake \
                --disaggregation-ib-device=mlx5_bond_0,mlx5_bond_1,mlx5_bond_2,mlx5_bond_3 \
                --kv-events-config='{"publisher":"zmq","endpoint":"tcp://*:5558","topic":"kv"}'
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: HGGC_EMBEDDED_COPY_THRESHOLD
              value: '0x10000'
            - name: SGLANG_ALLOW_OVERWRITE_LONGER_CONTEXT_LEN
              value: '1'
            - name: SGLANG_LOG_FORWARD_ITERS
              value: '1'
            - name: NCCL_SOCKET_IFNAME
              value: eth0
            - name: GLOO_SOCKET_IFNAME
              value: eth0
            - name: TP_SOCKET_IFNAME
              value: eth0
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: NCCL_MNNVL_ENABLE
              value: '1'
            - name: NCCL_CUMEM_ENABLE
              value: '1'
            - name: MC_LOG_LEVEL
              value: WARN
            - name: MC_NUM_QP_PER_EP
              value: '4'
            ports:
            - name: http
              containerPort: 30000
              protocol: TCP
              hostPort: 30000
            - name: dist
              containerPort: 29500
              protocol: TCP
              hostPort: 29500
            - name: kv-events
              containerPort: 5558
              protocol: TCP
              hostPort: 5558
            resources:
              requests:
                cpu: '160'
                memory: 900Gi
                t-head.cn/ppu: '8'
                rdma/hca: '1'
              limits:
                cpu: '240'
                memory: 1200Gi
                t-head.cn/ppu: '8'
                rdma/hca: '1'
            readinessProbe:
              httpGet:
                path: /health
                port: 30000
              periodSeconds: 10
              failureThreshold: 60
            volumeMounts:
            - name: models
              mountPath: /mnt/models
            - name: cache
              mountPath: /mnt/cache
            - name: dshm
              mountPath: /dev/shm
          volumes:
          - name: models
            persistentVolumeClaim:
              claimName: model-pvc
          - name: cache
            emptyDir:
              medium: Memory
              sizeLimit: 32Gi
          - name: dshm
            emptyDir:
              medium: Memory
              sizeLimit: 64Gi
      restartPolicyConfig:
        type: RecreateRoleInstanceOnPodRestart
  - name: router
    replicas: 1
    dependencies:
    - prefill
    - decode
    standalonePattern:
      template:
        metadata:
          labels:
            app: sglang-router
            component: router
            model: qwen3.8-2.4t-a95b
            deployment-type: pd-1p1d
        spec:
          containers:
          - name: router
            image: lmsysorg/sgl-router:v0.1.0
            imagePullPolicy: IfNotPresent
            args:
            - --host
            - 0.0.0.0
            - --port
            - '30002'
            - --model-id
            - qwen3.8-2.4t-a95b
            - --tokenizer-path
            - /mnt/models/qwen3.8-2.4t-a95b/tokenizer.json
            - --policy
            - cache_aware
            - --worker-urls
            - http://qwen38-24t-a95b-pd-prefill-0-0.s-qwen38-24t-a95b-pd-prefill:30000
            - http://qwen38-24t-a95b-pd-decode-0-0.s-qwen38-24t-a95b-pd-decode:30000
            - --stale-request-timeout-secs
            - '3600'
            ports:
            - name: http
              containerPort: 30002
              protocol: TCP
            readinessProbe:
              httpGet:
                path: /readyz
                port: 30002
              periodSeconds: 10
              failureThreshold: 60
            livenessProbe:
              httpGet:
                path: /healthz
                port: 30002
              periodSeconds: 10
              failureThreshold: 90
            volumeMounts:
            - name: models
              mountPath: /mnt/models
              readOnly: true
            resources:
              requests:
                cpu: '8'
                memory: 16Gi
              limits:
                cpu: '16'
                memory: 32Gi
          volumes:
          - name: models
            persistentVolumeClaim:
              claimName: model-pvc
              readOnly: true
```

将清单保存为 `pd-1p1d.yaml` 并部署：

```bash
kubectl apply --server-side -f pd-1p1d.yaml
kubectl wait --for=condition=Ready \
  rbg/qwen38-24t-a95b-pd \
  -n ppu --timeout=7200s
```

在预填充和解码都就绪并注册之前，路由器保持未就绪状态。

## 4. 冒烟测试

### 4.1 聚合冒烟测试

检查 RBG 和 Pod 状态：

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=qwen38-24t-a95b-agg -o wide

kubectl get rbg qwen38-24t-a95b-agg -n ppu
```

检查健康状态和模型列表：

```bash
kubectl exec -n ppu qwen38-24t-a95b-agg-sglang-0-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:30000/health

kubectl exec -n ppu qwen38-24t-a95b-agg-sglang-0-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:30000/v1/models
```

发送实际推理请求：

```bash
kubectl exec -n ppu qwen38-24t-a95b-agg-sglang-0-0 -c sglang -- \
  curl -sS http://127.0.0.1:30000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "qwen3.8-2.4t-a95b",
    "messages": [
      {"role": "user", "content": "Introduce yourself in one sentence."}
    ],
    "max_tokens": 128,
    "temperature": 0
  }'
```

预期结果：

```text
GET /health         -> HTTP/1.1 200 OK
GET /v1/models      -> HTTP/1.1 200 OK with model id "qwen3.8-2.4t-a95b"
POST /v1/chat/...   -> HTTP/1.1 200 OK with generated text
```

### 4.2 PD 冒烟测试

检查预填充、解码和路由器是否存在并就绪：

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=qwen38-24t-a95b-pd -o wide

kubectl get rbg qwen38-24t-a95b-pd -n ppu
```

检查预填充和解码的健康状态：

```bash
kubectl exec -n ppu qwen38-24t-a95b-pd-prefill-0-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:30000/health

kubectl exec -n ppu qwen38-24t-a95b-pd-decode-0-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:30000/health
```

通过 `s-qwen38-24t-a95b-pd-router` Service 检查路由器：

```bash
kubectl exec -n ppu qwen38-24t-a95b-pd-prefill-0-0 -c sglang -- \
  curl -sS -i http://s-qwen38-24t-a95b-pd-router:30002/readyz

kubectl exec -n ppu qwen38-24t-a95b-pd-prefill-0-0 -c sglang -- \
  curl -sS -i http://s-qwen38-24t-a95b-pd-router:30002/v1/models
```

通过路由器发送实际推理请求：

```bash
kubectl exec -n ppu qwen38-24t-a95b-pd-prefill-0-0 -c sglang -- \
  curl -sS http://s-qwen38-24t-a95b-pd-router:30002/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "qwen3.8-2.4t-a95b",
    "messages": [
      {"role": "user", "content": "Introduce yourself in one sentence."}
    ],
    "max_tokens": 128,
    "temperature": 0
  }'
```

预期结果：

```text
Prefill /health      -> HTTP/1.1 200 OK
Decode /health       -> HTTP/1.1 200 OK
Router /readyz       -> HTTP/1.1 200 OK
Router /v1/models    -> HTTP/1.1 200 OK with model id "qwen3.8-2.4t-a95b"
Router /v1/chat/...  -> HTTP/1.1 200 OK with generated text
```

检查角色日志：

```bash
kubectl logs -n ppu qwen38-24t-a95b-pd-prefill-0-0 -c sglang --tail=100
kubectl logs -n ppu qwen38-24t-a95b-pd-decode-0-0 -c sglang --tail=100
kubectl logs -n ppu qwen38-24t-a95b-pd-router-0 -c router --tail=100
```

转发路由器 Pod 的端口，以便在本地测试：

```bash
kubectl port-forward -n ppu pod/qwen38-24t-a95b-pd-router-0 30002:30002
curl http://127.0.0.1:30002/v1/models
```

## 清理资源

验证完成后删除 RBG 对象：

```bash
kubectl delete -f agg.yaml --ignore-not-found
kubectl delete -f pd-1p1d.yaml --ignore-not-found
```

仅当不再需要模型权重时才删除命名空间和 PVC。

## 运维说明

- 更改 SGLang 版本、PPU 运行时、模型量化或启动参数会使冒烟测试结果无效。每次更改后都要重新运行冒烟测试。
- 启动参数发生变化时，删除并重新创建 RBG，不要依赖原地更新。
- 模型 PVC 存储权重；本指南为 DeepGEMM/JIT 缓存挂载独立的临时 `cache` 卷。如果需要跨重启复用缓存，请使用 hostPath 或持久卷。
- 模型较大，首次加载可能耗时较长。请根据需要延长就绪超时时间和 `--timeout` 的值。
- 经过验证的 2 节点解码配置是用于冒烟测试的简化 PD 设置；官方性能配方使用更大规模的解码部署。
- 路由器的版本与 SGLang 分开。该清单使用静态 `--worker-urls`；如果更改 RBG/角色名称或副本数，请更新路由器参数。
