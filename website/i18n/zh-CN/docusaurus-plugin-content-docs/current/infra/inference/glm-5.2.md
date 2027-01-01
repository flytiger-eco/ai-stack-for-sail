---
sidebar_position: 8
title: GLM 5.2
description: 使用 RBG 在 PPU 上部署 GLM 5.2 MXFP4-FP8，支持聚合和 PD 分离两种模式。
---

# GLM 5.2

本指南使用 [RoleBasedGroup (RBG)](./rbg.md) 和 SGLang 在 PPU 节点上部署 GLM 5.2 MXFP4-FP8。

| 拓扑 | 角色 | 入口 | PPU |
| --- | --- | --- | --- |
| 聚合 | `sglang` | SGLang HTTP 端口 `8999` | 8 |
| PD 分离 (1P1D) | `prefill`, `decode`, `router` | sgl-router HTTP 端口 `8000` | 24 |

这些示例使用命名空间 `ppu`、PVC `model-pvc` 和模型路径 `/mnt/models/glm-5.2-mxfp4-fp8`。请根据你的环境替换这些值。

## 1. 前置条件

- **Kubernetes 集群**：Kubernetes 1.24 或更高版本，并可使用 `kubectl` 访问集群。
- **RBG**：已安装 RBG，并使用 `workloads.x-k8s.io/v1alpha2` API：

  ```bash
  kubectl get crd rolebasedgroups.workloads.x-k8s.io
  ```

- **PPU 设备**：节点上有足够的 PPU 资源可用。聚合拓扑在一个 Pod 中使用 8 个 PPU (TP8)，PD 1P1D 拓扑的预填充使用 8 个 PPU，解码使用 16 个 PPU（2 个节点 × 8 PPU）。如果 PPU 节点设置了标签或污点，请相应添加 `nodeSelector` 或 `tolerations`。
- **模型 PVC**：名为 `model-pvc` 的 PersistentVolumeClaim 必须在模型下载期间可写，并可被所有服务 Pod 读取。多节点或 PD 部署必须使用 ReadWriteMany 或等效的共享存储。PVC 容量必须能够容纳完整的模型权重。
- **RDMA 和宿主机网络（PD 分离）**：预填充和解码节点必须提供 RDMA 设备，并且集群必须公开 `rdma/hca` 资源。RDMA 工作负载使用 `hostNetwork: true`；本指南使用固定宿主机端口：
  - 聚合：HTTP `8999`
  - 预填充：HTTP `8999`、bootstrap `8998`、KV 事件 `5557`
  - 解码：HTTP `8997`，分布式 `20000`，KV 事件 `5558`
  - 路由器：HTTP `8000`
  确保目标节点上的端口空闲，并避免与其他工作负载重叠。相同角色 Pod 在单 Pod 角色上使用 `podAntiAffinity`，因此副本不会在一个节点上绑定相同的宿主机端口。对于多节点 LWP 角色，每个 Pod 请求 8 个 PPU，因此会占用独立节点。
- **容器镜像**：服务 Pod 可以拉取以下镜像或其镜像副本，路由器可以拉取 `lmsysorg/sgl-router:v0.1.0`。如果镜像位于私有镜像仓库中，请创建一个镜像拉取密钥并将 `imagePullSecrets` 添加到 Pod 模板中。

  ```text
  maas-registry-vpc.cn-wulanchabu.cr.aliyuncs.com/llminfer/ppu:v0.5.14_34dc212feb_ppu-dev-0.5.14_20260917_144834
  ```

SGLang 镜像通过 `/server_info` 暴露 `disaggregation_mode` 和 `disaggregation_bootstrap_port`；sgl-router 读取这些字段以区分预填充和解码并找到 bootstrap 端口。

- 1P1D 拓扑需要 3 个节点，每个节点有 8 个 PPU：1 个预填充节点和 2 个解码节点。预填充使用 `leaderWorkerPattern` 与 `size: 1` 和 `replicas: 1`；解码使用 `leaderWorkerPattern` 和 `size: 2`（1 个 Leader + 1 个 Worker）。
- 经过验证的镜像来自模型交付环境；如有需要，请将其同步到你自己的镜像仓库。Pod 按照已验证清单中的配置，以 `securityContext.privileged: true` 运行。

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
  name: model-pull-glm-52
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
            --model "T-HEAD/GLM-5.2-MoE-Quant-W-MXFP4-A-MXFP4-Dense-Quant-W-FP8-PerChannel-A-FP8-PerToken" \
            --local_dir /mnt/models/glm-5.2-mxfp4-fp8 \
            --max-workers 8
          ls -la /mnt/models/glm-5.2-mxfp4-fp8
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
kubectl wait --for=condition=complete job/model-pull-glm-52 -n ppu --timeout=7200s
kubectl logs job/model-pull-glm-52 -n ppu
kubectl delete job model-pull-glm-52 -n ppu
```

如果权重已存储在对象存储或宿主机文件系统中，请使用现有机制将它们同步到 PVC 上的 `/mnt/models/glm-5.2-mxfp4-fp8`，无需再使用此 Job。

## 3. 部署推理服务

先使用聚合拓扑验证 GLM 5.2 MXFP4-FP8、镜像、PPU 插件和 PVC。需要独立扩缩预填充和解码时，再部署 PD 分离拓扑。

### 3.1 聚合部署

在聚合拓扑中，单个 `sglang` 角色在 8 个 PPU 上运行 TP8，并启用 DSA 注意力、EAGLE 推测解码和预填充上下文并行。

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: glm-52-agg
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
            model: glm-5.2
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
                    rbg.workloads.x-k8s.io/group-name: glm-52-agg
                    component: sglang
                topologyKey: kubernetes.io/hostname
          containers:
          - name: sglang
            image: maas-registry-vpc.cn-wulanchabu.cr.aliyuncs.com/llminfer/ppu:v0.5.14_34dc212feb_ppu-dev-0.5.14_20260917_144834
            imagePullPolicy: IfNotPresent
            command:
            - sh
            - -c
            - |-
              set -e
              mkdir -p /cache/deepgemm
              exec python3 -m sglang.launch_server \
                --host 0.0.0.0 \
                --port 8999 \
                --model-path /mnt/models/glm-5.2-mxfp4-fp8 \
                --served-model-name GLM-5.2-MXFP4-FP8 \
                --tp-size 8 \
                --attention-backend dsa \
                --dsa-prefill-backend flashmla_sparse_q8 \
                --dsa-decode-backend flashmla_sparse_q8 \
                --mem-fraction-static 0.85 \
                --kv-cache-dtype fp8_e4m3 \
                --speculative-algorithm EAGLE \
                --speculative-num-steps 3 \
                --speculative-eagle-topk 1 \
                --speculative-num-draft-tokens 4 \
                --speculative-attention-mode decode \
                --watchdog-timeout 3600 \
                --dist-timeout 3600 \
                --cuda-graph-max-bs 64 \
                --max-running-requests 64 \
                --num-continuous-decode-steps 1 \
                --trust-remote-code \
                --disable-custom-all-reduce \
                --disable-shared-experts-fusion \
                --disable-radix-cache \
                --enable-metrics \
                --reasoning-parser glm45 \
                --tool-call-parser glm47 \
                --chunked-prefill-size 32768 \
                --max-prefill-tokens 32768 \
                --enforce-disable-flashinfer-allreduce-fusion \
                --enable-nsa-prefill-context-parallel \
                --nsa-prefill-cp-mode round-robin-split \
                --attn-cp-size 8
            securityContext:
              privileged: true
            env:
            - name: GLOO_SOCKET_IFNAME
              value: eth0
            - name: NCCL_SOCKET_IFNAME
              value: eth0
            - name: TP_SOCKET_IFNAME
              value: eth0
            - name: SGLANG_DG_CACHE_DIR
              value: /cache/deepgemm
            - name: DG_JIT_CACHE_DIR
              value: /cache/deepgemm
            - name: DG_CACHE_DIR
              value: /cache/deepgemm
            - name: SGLANG_NSA_FLASHMLA_BACKEND_DECODE_COMPUTE_FP8
              value: '1'
            - name: SGLANG_NSA_DUAL_STREAM
              value: '0'
            - name: SGLANG_JIT_DEEPGEMM_FAST_WARMUP
              value: '1'
            - name: SGLANG_OPT_USE_FP4_INDEXER_CACHE
              value: '1'
            - name: SGLANG_DSA_KV_FLAT_FP8
              value: '1'
            ports:
            - name: http
              containerPort: 8999
              protocol: TCP
              hostPort: 8999
            resources:
              requests:
                cpu: '64'
                memory: 1024Gi
                t-head.cn/ppu: '8'
              limits:
                cpu: '128'
                memory: 1500Gi
                t-head.cn/ppu: '8'
            readinessProbe:
              httpGet:
                path: /health
                port: 8999
              periodSeconds: 10
              failureThreshold: 3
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
  rbg/glm-52-agg \
  -n ppu --timeout=3600s
```

### 3.2 使用 SGLang Router 部署 PD 分离服务

在 PD 分离拓扑中，预填充运行 1 个单节点 TP8 + CP8 实例，解码运行 1 个跨 2 个节点的 TP16 + EP16 + DP16 实例。sgl-router 取代了 GIE 前端入口，并通过带有静态 `--worker-urls` 的 RBG 无头 Service DNS 连接到预填充和解码 Leader Pod。

关键配置说明：

- **预填充**：1 个实例，1 个节点/8 PPU；TP8 + CP8 + `moe-a2a-backend deepep` 与 `deepep-mode normal`，启用 HiCache，最大运行请求数 128。
- **解码**：1 个实例，`leaderWorkerPattern` 大小为 2（1 个 Leader + 1 个 Worker，2 个节点/16 PPU）；TP16 + EP16 + DP16。`--dist-init-addr`、`--nnodes` 和 `--node-rank` 使用 RBG LWP 环境变量。
- **路由器使用 Leader Pod DNS 名称**：`--worker-urls` 通过 RBG 无头 Service 列出预填充 Leader Pod (`<rbg>-prefill-0-0`) 和解码 Leader Pod (`<rbg>-decode-0-0`)。如果你更改 RBG 名称、角色名称或副本数，请更新此列表。
- **宿主机端口**：预填充使用 `8999`/`8998`/`5557`，解码使用 `8997`/`20000`/`5558`。每个引擎 Pod 请求 8 个 PPU，因此不同实例的 Pod 占用不同的节点。
- **KV 事件**通过 `--kv-events-config` 启用，供 sgl-router 的 `cache_aware` 策略使用。

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: glm-52-pd
  namespace: ppu
spec:
  roles:
  - name: prefill
    replicas: 1
    leaderWorkerPattern:
      size: 1
      sharedServiceSelection: LeaderOnly
      template:
        metadata:
          labels:
            app: sglang-inference
            role: prefill
            model: glm-5.2
            deployment-type: pd-disaggregated
        spec:
          hostIPC: true
          hostPID: true
          hostNetwork: true
          dnsPolicy: ClusterFirstWithHostNet
          containers:
          - name: sglang
            image: maas-registry-vpc.cn-wulanchabu.cr.aliyuncs.com/llminfer/ppu:v0.5.14_34dc212feb_ppu-dev-0.5.14_20260917_144834
            imagePullPolicy: IfNotPresent
            command:
            - sh
            - -c
            - |-
              set -e
              mkdir -p /cache/deepgemm
              exec python3 -m sglang.launch_server \
                --model-path /mnt/models/glm-5.2-mxfp4-fp8 \
                --served-model-name GLM-5.2-MXFP4-FP8 \
                --trust-remote-code \
                --host 0.0.0.0 \
                --port 8999 \
                --tp-size 8 \
                --dp-size 1 \
                --attn-cp-size 8 \
                --enable-nsa-prefill-context-parallel \
                --nsa-prefill-cp-mode round-robin-split \
                --attention-backend dsa \
                --dsa-prefill-backend flashmla_sparse_q8 \
                --dsa-decode-backend flashmla_sparse_q8 \
                --kv-cache-dtype fp8_e4m3 \
                --mem-fraction-static 0.88 \
                --disable-shared-experts-fusion \
                --moe-a2a-backend deepep \
                --deepep-mode normal \
                --speculative-algorithm EAGLE \
                --speculative-num-steps 3 \
                --speculative-eagle-topk 1 \
                --speculative-num-draft-tokens 4 \
                --context-length 262144 \
                --chunked-prefill-size 32768 \
                --max-prefill-tokens 65536 \
                --max-running-requests 128 \
                --disable-custom-all-reduce \
                --disable-flashinfer-autotune \
                --watchdog-timeout 3600 \
                --dist-timeout 3600 \
                --reasoning-parser glm45 \
                --tool-call-parser glm47 \
                --enable-hierarchical-cache \
                --hicache-write-policy write_through \
                --hicache-size 1024 \
                --hicache-mem-layout page_first_direct \
                --hicache-io-backend kernel \
                --enable-metrics \
                --enable-cache-report \
                --log-level debug \
                --uvicorn-access-log-exclude-prefixes /metrics /health \
                --disaggregation-mode prefill \
                --disaggregation-transfer-backend mooncake \
                --disaggregation-bootstrap-port 8998 \
                --disaggregation-ib-device mlx5_bond_0,mlx5_bond_1,mlx5_bond_2,mlx5_bond_3 \
                --kv-events-config='{"publisher":"zmq","endpoint":"tcp://*:5557","topic":"kv"}' \
                --force-sampling-params '{"repetition_penalty": 1.05}'
            securityContext:
              privileged: true
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: HGGC_EMBEDDED_COPY_THRESHOLD
              value: '0x10000'
            - name: SGLANG_WARMUP_TIMEOUT
              value: '3600'
            - name: NCCL_MNNVL_ENABLE
              value: '1'
            - name: NCCL_CUMEM_ENABLE
              value: '1'
            - name: NCCL_DEBUG_SUBSYS
              value: INIT
            - name: NCCL_DEBUG
              value: INFO
            - name: SGLANG_DG_CACHE_DIR
              value: /cache/deepgemm
            - name: DG_JIT_CACHE_DIR
              value: /cache/deepgemm
            - name: DG_CACHE_DIR
              value: /cache/deepgemm
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: GLOO_SOCKET_IFNAME
              value: eth0
            - name: NCCL_SOCKET_IFNAME
              value: eth0
            - name: TP_SOCKET_IFNAME
              value: eth0
            - name: MC_LOG_LEVEL
              value: TRACE
            - name: MC_NUM_QP_PER_EP
              value: '4'
            - name: MC_TE_METRIC
              value: '1'
            - name: SGLANG_SAIL_DEEPEP_RECV_HOOK
              value: '0'
            - name: DEEPEP_TIMEOUT_SECONDS
              value: '3600'
            - name: SGLANG_DISAGGREGATION_ALL_CP_RANKS_TRANSFER
              value: '1'
            - name: DG_USE_MOE_DYNAMIC_TILE
              value: '1'
            - name: SGLANG_INTERNODE_HIER_ALL_GATHER
              value: '1'
            - name: SGLANG_OPT_USE_FP4_INDEXER_CACHE
              value: '1'
            - name: SGLANG_ENABLE_CACHELINK
              value: '0'
            - name: SGLANG_DSA_KV_FLAT_FP8
              value: '1'
            - name: SGLANG_OPT_ULTRA_EP_PPU
              value: '1'
            - name: SGLANG_OPT_ULTRA_EP_PPU_REDUNDANT_PER_RANK
              value: '1'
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
                cpu: '64'
                memory: 1200Gi
                t-head.cn/ppu: '8'
                rdma/hca: '1'
              limits:
                cpu: '128'
                memory: 1600Gi
                t-head.cn/ppu: '8'
                rdma/hca: '1'
            readinessProbe:
              httpGet:
                path: /health
                port: 8999
              periodSeconds: 10
              timeoutSeconds: 10
              failureThreshold: 3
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
      restartPolicy: None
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
            model: glm-5.2
            deployment-type: pd-disaggregated
        spec:
          hostIPC: true
          hostPID: true
          hostNetwork: true
          dnsPolicy: ClusterFirstWithHostNet
          containers:
          - name: sglang
            image: maas-registry-vpc.cn-wulanchabu.cr.aliyuncs.com/llminfer/ppu:v0.5.14_34dc212feb_ppu-dev-0.5.14_20260917_144834
            imagePullPolicy: IfNotPresent
            command:
            - sh
            - -c
            - |-
              set -e
              mkdir -p /cache/deepgemm
              exec python3 -m sglang.launch_server \
                --model-path /mnt/models/glm-5.2-mxfp4-fp8 \
                --served-model-name GLM-5.2-MXFP4-FP8 \
                --trust-remote-code \
                --host 0.0.0.0 \
                --port 8997 \
                --tp-size 16 \
                --ep-size 16 \
                --enable-dp-attention --dp-size 16 \
                --enable-dp-lm-head \
                --moe-a2a-backend deepep --deepep-mode low_latency \
                --moe-dense-tp-size 1 \
                --attention-backend dsa \
                --dsa-prefill-backend flashmla_sparse_q8 \
                --dsa-decode-backend flashmla_sparse_q8 \
                --kv-cache-dtype fp8_e4m3 \
                --mem-fraction-static 0.9 \
                --disable-shared-experts-fusion \
                --speculative-algorithm EAGLE \
                --speculative-num-steps 3 \
                --speculative-eagle-topk 1 \
                --speculative-num-draft-tokens 4 \
                --disable-custom-all-reduce \
                --disable-flashinfer-autotune \
                --watchdog-timeout 3600 \
                --dist-timeout 3600 \
                --reasoning-parser glm45 \
                --tool-call-parser glm47 \
                --max-running-requests 256 \
                --cuda-graph-max-bs 48 \
                --enable-metrics \
                --enable-cache-report \
                --log-level debug \
                --uvicorn-access-log-exclude-prefixes /metrics /health \
                --disaggregation-mode decode \
                --disaggregation-transfer-backend mooncake \
                --disaggregation-decode-enable-radix-cache \
                --disaggregation-ib-device mlx5_bond_0,mlx5_bond_1,mlx5_bond_2,mlx5_bond_3 \
                --dist-init-addr ${RBG_LWP_LEADER_ADDRESS}:20000 \
                --nnodes ${RBG_LWP_GROUP_SIZE} \
                --node-rank ${RBG_LWP_WORKER_INDEX} \
                --kv-events-config='{"publisher":"zmq","endpoint":"tcp://*:5558","topic":"kv"}' \
                --force-sampling-params '{"repetition_penalty": 1.05}'
            securityContext:
              privileged: true
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: HGGC_EMBEDDED_COPY_THRESHOLD
              value: '0x10000'
            - name: SGLANG_WARMUP_TIMEOUT
              value: '3600'
            - name: NCCL_MNNVL_ENABLE
              value: '1'
            - name: NCCL_CUMEM_ENABLE
              value: '1'
            - name: NCCL_DEBUG_SUBSYS
              value: INIT
            - name: NCCL_DEBUG
              value: INFO
            - name: SGLANG_DG_CACHE_DIR
              value: /cache/deepgemm
            - name: DG_JIT_CACHE_DIR
              value: /cache/deepgemm
            - name: DG_CACHE_DIR
              value: /cache/deepgemm
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: GLOO_SOCKET_IFNAME
              value: eth0
            - name: NCCL_SOCKET_IFNAME
              value: eth0
            - name: TP_SOCKET_IFNAME
              value: eth0
            - name: MC_LOG_LEVEL
              value: TRACE
            - name: MC_NUM_QP_PER_EP
              value: '4'
            - name: MC_TE_METRIC
              value: '1'
            - name: SGLANG_SAIL_DEEPEP_RECV_HOOK
              value: '0'
            - name: DEEPEP_TIMEOUT_SECONDS
              value: '3600'
            - name: SGLANG_DISAGGREGATION_ALL_CP_RANKS_TRANSFER
              value: '1'
            - name: DG_USE_MOE_DYNAMIC_TILE
              value: '1'
            - name: SGLANG_INTERNODE_HIER_ALL_GATHER
              value: '1'
            - name: SGLANG_OPT_USE_FP4_INDEXER_CACHE
              value: '1'
            - name: SGLANG_ENABLE_CACHELINK
              value: '0'
            - name: SGLANG_DSA_KV_FLAT_FP8
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '256'
            ports:
            - name: http
              containerPort: 8997
              protocol: TCP
              hostPort: 8997
            - name: dist
              containerPort: 20000
              protocol: TCP
              hostPort: 20000
            - name: kv-events
              containerPort: 5558
              protocol: TCP
              hostPort: 5558
            resources:
              requests:
                cpu: '64'
                memory: 1200Gi
                t-head.cn/ppu: '8'
                rdma/hca: '1'
              limits:
                cpu: '128'
                memory: 1600Gi
                t-head.cn/ppu: '8'
                rdma/hca: '1'
            readinessProbe:
              httpGet:
                path: /health
                port: 8997
              periodSeconds: 10
              timeoutSeconds: 10
              failureThreshold: 3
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
      restartPolicy: None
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
            model: glm-5.2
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
            - GLM-5.2-MXFP4-FP8
            - --tokenizer-path
            - /mnt/models/glm-5.2-mxfp4-fp8/tokenizer.json
            - --policy
            - cache_aware
            - --worker-urls
            - http://glm-52-pd-prefill-0-0.s-glm-52-pd-prefill:8999
            - http://glm-52-pd-decode-0-0.s-glm-52-pd-decode:8997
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
  rbg/glm-52-pd \
  -n ppu --timeout=3600s
```

在预填充和解码都就绪并注册之前，路由器保持未就绪状态。

## 4. 冒烟测试

### 4.1 聚合冒烟测试

检查 RBG 和 Pod 状态：

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=glm-52-agg -o wide

kubectl get rbg glm-52-agg -n ppu
```

检查健康状态和模型列表：

```bash
kubectl exec -n ppu glm-52-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu glm-52-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/v1/models
```

发送实际推理请求：

```bash
kubectl exec -n ppu glm-52-agg-sglang-0 -c sglang -- \
  curl -sS http://127.0.0.1:8999/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "GLM-5.2-MXFP4-FP8",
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
GET /v1/models      -> HTTP/1.1 200 OK with model id "GLM-5.2-MXFP4-FP8"
POST /v1/chat/...   -> HTTP/1.1 200 OK with generated text
```

### 4.2 PD 冒烟测试

检查预填充、解码和路由器是否存在并就绪：

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=glm-52-pd -o wide

kubectl get rbg glm-52-pd -n ppu
```

检查预填充和解码的健康状态：

```bash
kubectl exec -n ppu glm-52-pd-prefill-0-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu glm-52-pd-decode-0-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8997/health
```

通过 `s-glm-52-pd-router` Service 检查路由器：

```bash
kubectl exec -n ppu glm-52-pd-prefill-0-0 -c sglang -- \
  curl -sS -i http://s-glm-52-pd-router:8000/readyz

kubectl exec -n ppu glm-52-pd-prefill-0-0 -c sglang -- \
  curl -sS -i http://s-glm-52-pd-router:8000/v1/models
```

通过路由器发送实际推理请求：

```bash
kubectl exec -n ppu glm-52-pd-prefill-0-0 -c sglang -- \
  curl -sS http://s-glm-52-pd-router:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "GLM-5.2-MXFP4-FP8",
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
Router /v1/models    -> HTTP/1.1 200 OK with model id "GLM-5.2-MXFP4-FP8"
Router /v1/chat/...  -> HTTP/1.1 200 OK with generated text
```

检查角色日志：

```bash
kubectl logs -n ppu glm-52-pd-prefill-0-0 -c sglang --tail=100
kubectl logs -n ppu glm-52-pd-decode-0-0 -c sglang --tail=100
kubectl logs -n ppu glm-52-pd-router-0 -c router --tail=100
```

转发路由器 Pod 的端口，以便在本地测试：

```bash
kubectl port-forward -n ppu pod/glm-52-pd-router-0 8000:8000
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
- 原始验证清单使用了 `paic.nodetype` 等节点标签；请替换为你的集群标签，或配置 tolerations 和节点亲和性。
- 原始文档验证了带有 GIE 前端入口的 4P1D 布局；本指南使用带有 sgl-router 和静态端口的 1P1D。用于生产环境前，请验证集群中的路由和调度。
- 路由器的版本与 SGLang 分开。该清单使用静态 `--worker-urls`；如果更改 RBG/角色名称或副本数，请更新路由器参数。
