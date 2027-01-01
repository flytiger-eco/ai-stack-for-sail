---
sidebar_position: 3
title: DeepSeek V4 Flash
description: 使用 RBG 在 PPU 上部署 DeepSeek V4 Flash 0731，支持聚合和 PD 分离两种模式。
---

# DeepSeek V4 Flash

本指南使用 [RoleBasedGroup (RBG)](./rbg.md) 和 SGLang 在 PPU 节点上部署 DeepSeek V4 Flash (0731)。

| 拓扑 | 角色 | 入口 | PPU |
| --- | --- | --- | --- |
| 聚合 | `sglang` | SGLang HTTP 端口 `30002` | 4 |
| PD 分离 (1P1D) | `prefill`, `decode`, `router` | sgl-router HTTP 端口 `8000` | 8 |

这些示例使用命名空间 `ppu`、PVC `model-pvc` 和模型路径 `/mnt/models/deepseek-v4-flash/main`。请根据你的环境替换这些值。

## 1. 前置条件

- **Kubernetes 集群**：Kubernetes 1.24 或更高版本，并可使用 `kubectl` 访问集群。
- **RBG**：已安装 RBG，并使用 `workloads.x-k8s.io/v1alpha2` API：

  ```bash
  kubectl get crd rolebasedgroups.workloads.x-k8s.io
  ```

- **PPU 设备**：节点上有足够的 PPU 资源可用。聚合拓扑在一个 Pod 中使用 4 个 PPU (TP4/EP4)，PD 1P1D 拓扑的预填充使用 4 个 PPU，解码使用 4 个 PPU。如果 PPU 节点设置了标签或污点，请相应添加 `nodeSelector` 或 `tolerations`。
- **模型 PVC**：名为 `model-pvc` 的 PersistentVolumeClaim 必须在模型下载期间可写，并可被所有服务 Pod 读取。多节点或 PD 部署必须使用 ReadWriteMany 或等效的共享存储。PVC 容量必须能够容纳完整的模型权重。
- **RDMA 和宿主机网络（PD 分离）**：预填充和解码节点必须提供 RDMA 设备，并且集群必须公开 `rdma/hca` 资源。RDMA 工作负载使用 `hostNetwork: true`；本指南使用固定宿主机端口：
  - 聚合：HTTP `30002`
  - 预填充：HTTP `8999`、bootstrap `8998`、KV 事件 `5557`
  - 解码：HTTP `8997`、KV 事件 `5558`
  - 路由器：HTTP `8000`
  确保目标节点上的端口空闲，并避免与其他工作负载重叠。相同角色 Pod 在单 Pod 角色上使用 `podAntiAffinity`，因此副本不会在一个节点上绑定相同的宿主机端口。对于多节点 LWP 角色，每个 Pod 请求 8 个 PPU，因此会占用独立节点。
- **容器镜像**：服务 Pod 可以拉取以下镜像或其镜像副本，路由器可以拉取 `lmsysorg/sgl-router:v0.1.0`。如果镜像位于私有镜像仓库中，请创建一个镜像拉取密钥并将 `imagePullSecrets` 添加到 Pod 模板中。

  ```text
  pkg.flytiger-eco.com/docker_release/llm:sdk2.2.0-pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.17-py312-20261001
  ```

SGLang 镜像通过 `/server_info` 暴露 `disaggregation_mode` 和 `disaggregation_bootstrap_port`；sgl-router 读取这些字段以区分预填充和解码并找到 bootstrap 端口。

- DeepSeek V4 Flash 0731 镜像基于 SGLang 0.5.17，启动时安装 `apache-tvm-ffi` 和 `z3-solver`；Pod 需要安装这些软件包的权限，或者镜像必须包含它们。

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
  name: model-pull-deepseek-v4-flash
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
            --model "deepseek-ai/DeepSeek-V4-Flash-0731" \
            --local_dir /mnt/models/deepseek-v4-flash/main \
            --max-workers 8
          ls -la /mnt/models/deepseek-v4-flash/main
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
kubectl wait --for=condition=complete job/model-pull-deepseek-v4-flash -n ppu --timeout=7200s
kubectl logs job/model-pull-deepseek-v4-flash -n ppu
kubectl delete job model-pull-deepseek-v4-flash -n ppu
```

如果权重已存储在对象存储或宿主机文件系统中，请使用现有机制将它们同步到 PVC 上的 `/mnt/models/deepseek-v4-flash/main`，无需再使用此 Job。

## 3. 部署推理服务

先使用聚合拓扑验证 DeepSeek V4 Flash (0731)、镜像、PPU 插件和 PVC。需要独立扩缩预填充和解码时，再部署 PD 分离拓扑。

### 3.1 聚合部署

在聚合拓扑中，单个 `sglang` 角色在一个进程中使用 TP4/EP4 跨 4 个 PPU 运行预填充和解码。Pod 使用 `hostNetwork: true` 并侦听固定端口 `30002`。

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: deepseek-v4-flash-agg
  namespace: ppu
spec:
  roles:
  - name: sglang
    replicas: 1
    standalonePattern:
      template:
        metadata:
          labels:
            app: sglang-inference
            component: sglang
            model: deepseek-v4-flash-0731
            deployment-type: aggregated
        spec:
          hostIPC: true
          hostPID: true
          hostNetwork: true
          dnsPolicy: ClusterFirstWithHostNet
          affinity:
            podAntiAffinity:
              requiredDuringSchedulingIgnoredDuringExecution:
              - labelSelector:
                  matchLabels:
                    rbg.workloads.x-k8s.io/group-name: deepseek-v4-flash-agg
                    component: sglang
                topologyKey: kubernetes.io/hostname
          containers:
          - name: sglang
            image: pkg.flytiger-eco.com/docker_release/llm:sdk2.2.0-pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.17-py312-20261001
            imagePullPolicy: IfNotPresent
            command:
            - sh
            - -c
            - |-
              set -e
              pip install --no-cache-dir apache-tvm-ffi==0.1.11 z3-solver==4.15.4.0
              mkdir -p /cache/deepgemm
              exec python3 -m sglang.launch_server \
                --host 0.0.0.0 \
                --port 30002 \
                --disable-radix-cache \
                --trust-remote-code \
                --model-path /mnt/models/deepseek-v4-flash/main \
                --served-model-name deepseek-v4-flash-0731 \
                --tp-size 4 \
                --ep-size 4 \
                --moe-a2a-backend deepep \
                --deepep-mode auto \
                --mem-fraction-static 0.83 \
                --dist-timeout 3600 \
                --watchdog-timeout 3600 \
                --enable-deepseek-v4-fp4-indexer \
                --disable-custom-all-reduce \
                --page-size 64 \
                --disable-shared-experts-fusion \
                --kv-cache-dtype fp8_e4m3 \
                --chunked-prefill-size 19968 \
                --skip-server-warmup \
                --cuda-graph-max-bs 8 \
                --max-running-requests 16 \
                --enable-nsa-prefill-context-parallel \
                --nsa-prefill-cp-mode round-robin-split
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: CUDA_VISIBLE_DEVICES
              value: 0,1,2,3
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: LD_LIBRARY_PATH
              value: /usr/local/lib/python3.12/site-packages/z3/lib
            - name: DG_USE_MOE_DYNAMIC_TILE
              value: '1'
            - name: HGGC_EMBEDDED_COPY_THRESHOLD
              value: '0x10000'
            - name: NCCL_CUMEM_ENABLE
              value: '1'
            - name: NCCL_MNNVL_ENABLE
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '256'
            - name: SGLANG_OPT_FLASHMLA_SPARSE_PREFILL
              value: '1'
            - name: SGLANG_SAIL_DEEPEP_RECV_HOOK
              value: '0'
            - name: SGLANG_WARMUP_TIMEOUT
              value: '3600'
            - name: SGLANG_DG_CACHE_DIR
              value: /cache/deepgemm
            - name: DG_JIT_CACHE_DIR
              value: /cache/deepgemm
            - name: DG_CACHE_DIR
              value: /cache/deepgemm
            ports:
            - name: http
              containerPort: 30002
              protocol: TCP
              hostPort: 30002
            resources:
              requests:
                cpu: '96'
                memory: 512Gi
                t-head.cn/ppu: '4'
              limits:
                cpu: '192'
                memory: 768Gi
                t-head.cn/ppu: '4'
            readinessProbe:
              httpGet:
                path: /health
                port: 30002
              periodSeconds: 10
              timeoutSeconds: 10
              failureThreshold: 90
            volumeMounts:
            - name: models
              mountPath: /mnt/models
            - name: cache
              mountPath: /cache
            - name: dshm
              mountPath: /dev/shm
          volumes:
          - name: models
            persistentVolumeClaim:
              claimName: model-pvc
          - name: dshm
            emptyDir:
              medium: Memory
              sizeLimit: 64Gi
          - name: cache
            emptyDir: {}

```

将清单保存为 `agg.yaml` 并部署：

```bash
kubectl apply --server-side -f agg.yaml
kubectl wait --for=condition=Ready \
  rbg/deepseek-v4-flash-agg \
  -n ppu --timeout=3600s
```

### 3.2 使用 SGLang Router 部署 PD 分离服务

在 PD 分离拓扑中，预填充和解码分别以独立角色运行，使用 TP4/EP4，并通过 Mooncake RDMA 传输 KV。sgl-router 通过 RBG 无头 Service DNS 和静态 `--worker-urls` 连接预填充和解码 Pod。不要在 PD 解码命令中添加上下文并行标志（`--enable-nsa-prefill-context-parallel`）；解码要求 `attn_cp_size == 1`。

关键配置说明：

- **预填充和解码**使用 `hostNetwork: true` 和固定端口，并通过 `podAntiAffinity` 避免同角色副本调度到同一节点。
- **请勿在解码时启用上下文并行**：聚合命令包括 `--enable-nsa-prefill-context-parallel` 和 `--nsa-prefill-cp-mode round-robin-split`，而两个 PD 引擎命令均不包含这些参数。在解码时启用它们会触发 `AssertionError: Decode cp size (4) should be equal to 1`，并导致 Pod 反复重启。
- **RDMA 资源**：预填充和解码请求 `rdma/hca: 1`；否则 Mooncake 会报告 `No RDMA devices found`。
- **KV 事件**通过 `--kv-events-config` 启用，供 sgl-router 的 `cache_aware` 策略使用。
- **路由器发现**使用静态 `--worker-urls` 指向 RBG 无头 Service DNS 名称，无需额外的 worker Service 或 ServiceAccount/RBAC。路由器从 `/server_info` 读取预填充 bootstrap 端口。
- **路由器启动顺序**通过 `dependencies: ["prefill", "decode"]` 指定。

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: deepseek-v4-flash-pd
  namespace: ppu
spec:
  roles:
  - name: prefill
    replicas: 1
    standalonePattern:
      template:
        metadata:
          labels:
            app: sglang-inference
            component: prefill
            model: deepseek-v4-flash-0731
            deployment-type: pd-1p1d
        spec:
          hostIPC: true
          hostPID: true
          hostNetwork: true
          dnsPolicy: ClusterFirstWithHostNet
          affinity:
            podAntiAffinity:
              requiredDuringSchedulingIgnoredDuringExecution:
              - labelSelector:
                  matchLabels:
                    rbg.workloads.x-k8s.io/group-name: deepseek-v4-flash-pd
                    component: prefill
                topologyKey: kubernetes.io/hostname
          containers:
          - name: sglang
            image: pkg.flytiger-eco.com/docker_release/llm:sdk2.2.0-pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.17-py312-20261001
            imagePullPolicy: IfNotPresent
            command:
            - sh
            - -c
            - |-
              set -e
              pip install --no-cache-dir apache-tvm-ffi==0.1.11 z3-solver==4.15.4.0
              mkdir -p /cache/deepgemm
              exec python3 -m sglang.launch_server \
                --host 0.0.0.0 \
                --port 8999 \
                --disable-radix-cache \
                --trust-remote-code \
                --model-path /mnt/models/deepseek-v4-flash/main \
                --served-model-name deepseek-v4-flash-0731 \
                --tp-size 4 \
                --ep-size 4 \
                --moe-a2a-backend deepep \
                --deepep-mode auto \
                --mem-fraction-static 0.83 \
                --dist-timeout 3600 \
                --watchdog-timeout 3600 \
                --enable-deepseek-v4-fp4-indexer \
                --disable-custom-all-reduce \
                --page-size 64 \
                --disable-shared-experts-fusion \
                --kv-cache-dtype fp8_e4m3 \
                --chunked-prefill-size 19968 \
                --skip-server-warmup \
                --cuda-graph-max-bs 8 \
                --max-running-requests 16 \
                --disaggregation-mode prefill \
                --disaggregation-transfer-backend mooncake \
                --disaggregation-ib-device mlx5_bond_0,mlx5_bond_1,mlx5_bond_2,mlx5_bond_3 \
                --disaggregation-bootstrap-port 8998 \
                --kv-events-config='{"publisher":"zmq","endpoint":"tcp://*:5557","topic":"kv"}'
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: CUDA_VISIBLE_DEVICES
              value: 0,1,2,3
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: LD_LIBRARY_PATH
              value: /usr/local/lib/python3.12/site-packages/z3/lib
            - name: DG_USE_MOE_DYNAMIC_TILE
              value: '1'
            - name: HGGC_EMBEDDED_COPY_THRESHOLD
              value: '0x10000'
            - name: NCCL_CUMEM_ENABLE
              value: '1'
            - name: NCCL_MNNVL_ENABLE
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '256'
            - name: SGLANG_OPT_FLASHMLA_SPARSE_PREFILL
              value: '1'
            - name: SGLANG_SAIL_DEEPEP_RECV_HOOK
              value: '0'
            - name: SGLANG_WARMUP_TIMEOUT
              value: '3600'
            - name: SGLANG_DG_CACHE_DIR
              value: /cache/deepgemm
            - name: DG_JIT_CACHE_DIR
              value: /cache/deepgemm
            - name: DG_CACHE_DIR
              value: /cache/deepgemm
            - name: MC_LOG_LEVEL
              value: WARN
            - name: MC_NUM_QP_PER_EP
              value: '4'
            ports:
            - name: http
              containerPort: 8999
              protocol: TCP
              hostPort: 8999
            - name: bootstrap
              containerPort: 8998
              protocol: TCP
              hostPort: 8998
            - name: kv-events
              containerPort: 5557
              protocol: TCP
              hostPort: 5557
            resources:
              requests:
                cpu: '96'
                memory: 512Gi
                t-head.cn/ppu: '4'
                rdma/hca: '1'
              limits:
                cpu: '192'
                memory: 768Gi
                t-head.cn/ppu: '4'
                rdma/hca: '1'
            readinessProbe:
              httpGet:
                path: /health
                port: 8999
              periodSeconds: 10
              timeoutSeconds: 10
              failureThreshold: 90
            volumeMounts:
            - name: models
              mountPath: /mnt/models
            - name: cache
              mountPath: /cache
            - name: dshm
              mountPath: /dev/shm
          volumes:
          - name: models
            persistentVolumeClaim:
              claimName: model-pvc
          - name: dshm
            emptyDir:
              medium: Memory
              sizeLimit: 64Gi
          - name: cache
            emptyDir: {}
  - name: decode
    replicas: 1
    standalonePattern:
      template:
        metadata:
          labels:
            app: sglang-inference
            component: decode
            model: deepseek-v4-flash-0731
            deployment-type: pd-1p1d
        spec:
          hostIPC: true
          hostPID: true
          hostNetwork: true
          dnsPolicy: ClusterFirstWithHostNet
          affinity:
            podAntiAffinity:
              requiredDuringSchedulingIgnoredDuringExecution:
              - labelSelector:
                  matchLabels:
                    rbg.workloads.x-k8s.io/group-name: deepseek-v4-flash-pd
                    component: decode
                topologyKey: kubernetes.io/hostname
          containers:
          - name: sglang
            image: pkg.flytiger-eco.com/docker_release/llm:sdk2.2.0-pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.17-py312-20261001
            imagePullPolicy: IfNotPresent
            command:
            - sh
            - -c
            - |-
              set -e
              pip install --no-cache-dir apache-tvm-ffi==0.1.11 z3-solver==4.15.4.0
              mkdir -p /cache/deepgemm
              exec python3 -m sglang.launch_server \
                --host 0.0.0.0 \
                --port 8997 \
                --disable-radix-cache \
                --trust-remote-code \
                --model-path /mnt/models/deepseek-v4-flash/main \
                --served-model-name deepseek-v4-flash-0731 \
                --tp-size 4 \
                --ep-size 4 \
                --moe-a2a-backend deepep \
                --deepep-mode auto \
                --mem-fraction-static 0.83 \
                --dist-timeout 3600 \
                --watchdog-timeout 3600 \
                --enable-deepseek-v4-fp4-indexer \
                --disable-custom-all-reduce \
                --page-size 64 \
                --disable-shared-experts-fusion \
                --kv-cache-dtype fp8_e4m3 \
                --chunked-prefill-size 19968 \
                --skip-server-warmup \
                --cuda-graph-max-bs 8 \
                --max-running-requests 16 \
                --disaggregation-mode decode \
                --disaggregation-transfer-backend mooncake \
                --disaggregation-ib-device mlx5_bond_0,mlx5_bond_1,mlx5_bond_2,mlx5_bond_3 \
                --kv-events-config='{"publisher":"zmq","endpoint":"tcp://*:5558","topic":"kv"}'
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: CUDA_VISIBLE_DEVICES
              value: 0,1,2,3
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: LD_LIBRARY_PATH
              value: /usr/local/lib/python3.12/site-packages/z3/lib
            - name: DG_USE_MOE_DYNAMIC_TILE
              value: '1'
            - name: HGGC_EMBEDDED_COPY_THRESHOLD
              value: '0x10000'
            - name: NCCL_CUMEM_ENABLE
              value: '1'
            - name: NCCL_MNNVL_ENABLE
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '256'
            - name: SGLANG_OPT_FLASHMLA_SPARSE_PREFILL
              value: '1'
            - name: SGLANG_SAIL_DEEPEP_RECV_HOOK
              value: '0'
            - name: SGLANG_WARMUP_TIMEOUT
              value: '3600'
            - name: SGLANG_DG_CACHE_DIR
              value: /cache/deepgemm
            - name: DG_JIT_CACHE_DIR
              value: /cache/deepgemm
            - name: DG_CACHE_DIR
              value: /cache/deepgemm
            - name: MC_LOG_LEVEL
              value: WARN
            - name: MC_NUM_QP_PER_EP
              value: '4'
            ports:
            - name: http
              containerPort: 8997
              protocol: TCP
              hostPort: 8997
            - name: kv-events
              containerPort: 5558
              protocol: TCP
              hostPort: 5558
            resources:
              requests:
                cpu: '96'
                memory: 512Gi
                t-head.cn/ppu: '4'
                rdma/hca: '1'
              limits:
                cpu: '192'
                memory: 768Gi
                t-head.cn/ppu: '4'
                rdma/hca: '1'
            readinessProbe:
              httpGet:
                path: /health
                port: 8997
              periodSeconds: 10
              timeoutSeconds: 10
              failureThreshold: 90
            volumeMounts:
            - name: models
              mountPath: /mnt/models
            - name: cache
              mountPath: /cache
            - name: dshm
              mountPath: /dev/shm
          volumes:
          - name: models
            persistentVolumeClaim:
              claimName: model-pvc
          - name: dshm
            emptyDir:
              medium: Memory
              sizeLimit: 64Gi
          - name: cache
            emptyDir: {}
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
            model: deepseek-v4-flash-0731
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
            - '8000'
            - --model-id
            - deepseek-v4-flash-0731
            - --tokenizer-path
            - /mnt/models/deepseek-v4-flash/main/tokenizer.json
            - --policy
            - cache_aware
            - --worker-urls
            - http://deepseek-v4-flash-pd-prefill-0.s-deepseek-v4-flash-pd-prefill:8999
            - http://deepseek-v4-flash-pd-decode-0.s-deepseek-v4-flash-pd-decode:8997
            - --stale-request-timeout-secs
            - '3600'
            ports:
            - name: http
              containerPort: 8000
              protocol: TCP
            readinessProbe:
              httpGet:
                path: /readyz
                port: 8000
              periodSeconds: 10
              failureThreshold: 60
            livenessProbe:
              httpGet:
                path: /healthz
                port: 8000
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
  rbg/deepseek-v4-flash-pd \
  -n ppu --timeout=3600s
```

在预填充和解码都就绪并注册之前，路由器保持未就绪状态。

## 4. 冒烟测试

### 4.1 聚合冒烟测试

检查 RBG 和 Pod 状态：

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=deepseek-v4-flash-agg -o wide

kubectl get rbg deepseek-v4-flash-agg -n ppu
```

检查健康状态和模型列表：

```bash
kubectl exec -n ppu deepseek-v4-flash-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:30002/health

kubectl exec -n ppu deepseek-v4-flash-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:30002/v1/models
```

发送实际推理请求：

```bash
kubectl exec -n ppu deepseek-v4-flash-agg-sglang-0 -c sglang -- \
  curl -sS http://127.0.0.1:30002/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "deepseek-v4-flash-0731",
    "messages": [
      {"role": "user", "content": "Introduce yourself in one sentence."}
    ],
    "max_tokens": 64,
    "temperature": 0
  }'
```

预期结果：

```text
GET /health         -> HTTP/1.1 200 OK
GET /v1/models      -> HTTP/1.1 200 OK with model id "deepseek-v4-flash-0731"
POST /v1/chat/...   -> HTTP/1.1 200 OK with generated text
```

### 4.2 PD 冒烟测试

检查预填充、解码和路由器是否存在并就绪：

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=deepseek-v4-flash-pd -o wide

kubectl get rbg deepseek-v4-flash-pd -n ppu
```

检查预填充和解码的健康状态：

```bash
kubectl exec -n ppu deepseek-v4-flash-pd-prefill-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu deepseek-v4-flash-pd-decode-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8997/health
```

通过 `s-deepseek-v4-flash-pd-router` Service 检查路由器：

```bash
kubectl exec -n ppu deepseek-v4-flash-pd-prefill-0 -c sglang -- \
  curl -sS -i http://s-deepseek-v4-flash-pd-router:8000/readyz

kubectl exec -n ppu deepseek-v4-flash-pd-prefill-0 -c sglang -- \
  curl -sS -i http://s-deepseek-v4-flash-pd-router:8000/v1/models
```

通过路由器发送实际推理请求：

```bash
kubectl exec -n ppu deepseek-v4-flash-pd-prefill-0 -c sglang -- \
  curl -sS http://s-deepseek-v4-flash-pd-router:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "deepseek-v4-flash-0731",
    "messages": [
      {"role": "user", "content": "Introduce yourself in one sentence."}
    ],
    "max_tokens": 64,
    "temperature": 0
  }'
```

预期结果：

```text
Prefill /health      -> HTTP/1.1 200 OK
Decode /health       -> HTTP/1.1 200 OK
Router /readyz       -> HTTP/1.1 200 OK
Router /v1/models    -> HTTP/1.1 200 OK with model id "deepseek-v4-flash-0731"
Router /v1/chat/...  -> HTTP/1.1 200 OK with generated text
```

检查角色日志：

```bash
kubectl logs -n ppu deepseek-v4-flash-pd-prefill-0 -c sglang --tail=100
kubectl logs -n ppu deepseek-v4-flash-pd-decode-0 -c sglang --tail=100
kubectl logs -n ppu deepseek-v4-flash-pd-router-0 -c router --tail=100
```

转发路由器 Pod 的端口，以便在本地测试：

```bash
kubectl port-forward -n ppu pod/deepseek-v4-flash-pd-router-0 8000:8000
curl http://127.0.0.1:8000/v1/models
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
- PD 使用 Mooncake RDMA (`--disaggregation-transfer-backend mooncake`)。如果你的环境不支持 RDMA，请在更改后端之前遵循与模型交付清单相同的故障排查路径。
- 路由器的版本与 SGLang 分开。该清单使用静态 `--worker-urls`；如果更改 RBG/角色名称或副本数，请更新路由器参数。
