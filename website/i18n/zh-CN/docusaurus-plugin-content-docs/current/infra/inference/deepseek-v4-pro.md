---
sidebar_position: 4
title: DeepSeek V4 Pro
description: 使用 RBG 在 PPU 上部署 DeepSeek V4 Pro 0813，支持聚合和 PD 分离两种模式。
---

# DeepSeek V4 Pro

本指南使用 [RoleBasedGroup (RBG)](./rbg.md) 和 SGLang 在 PPU 节点上部署 DeepSeek V4 Pro (0813)。

| 拓扑 | 角色 | 入口 | PPU |
| --- | --- | --- | --- |
| 聚合 | `sglang` | SGLang HTTP 端口 `8999` | 8 |
| PD 分离 (1P1D) | `prefill`, `decode`, `router` | sgl-router HTTP 端口 `8000` | 16 |

这些示例使用命名空间 `ppu`、PVC `model-pvc` 和模型路径 `/mnt/models/deepseek-v4-pro/main`。请根据你的环境替换这些值。

## 1. 前置条件

- **Kubernetes 集群**：Kubernetes 1.24 或更高版本，并可使用 `kubectl` 访问集群。
- **RBG**：已安装 RBG，并使用 `workloads.x-k8s.io/v1alpha2` API：

  ```bash
  kubectl get crd rolebasedgroups.workloads.x-k8s.io
  ```

- **PPU 设备**：节点上有足够的 PPU 资源可用。聚合拓扑在一个 Pod 中使用 8 个 PPU (TP8)，PD 1P1D 拓扑的预填充使用 8 个 PPU，解码使用 8 个 PPU。如果 PPU 节点设置了标签或污点，请相应添加 `nodeSelector` 或 `tolerations`。
- **模型 PVC**：名为 `model-pvc` 的 PersistentVolumeClaim 必须在模型下载期间可写，并可被所有服务 Pod 读取。多节点或 PD 部署必须使用 ReadWriteMany 或等效的共享存储。PVC 容量必须能够容纳完整的模型权重。
- **RDMA 和宿主机网络（PD 分离）**：预填充和解码节点必须提供 RDMA 设备，并且集群必须公开 `rdma/hca` 资源。RDMA 工作负载使用 `hostNetwork: true`；本指南使用固定宿主机端口：
  - 聚合：HTTP `8999`
  - 预填充：HTTP `8999`、bootstrap `8998`、KV 事件 `5557`
  - 解码：HTTP `8997`、KV 事件 `5558`
  - 路由器：HTTP `8000`
  确保目标节点上的端口空闲，并避免与其他工作负载重叠。相同角色 Pod 在单 Pod 角色上使用 `podAntiAffinity`，因此副本不会在一个节点上绑定相同的宿主机端口。对于多节点 LWP 角色，每个 Pod 请求 8 个 PPU，因此会占用独立节点。
- **容器镜像**：服务 Pod 可以拉取以下镜像或其镜像副本，路由器可以拉取 `lmsysorg/sgl-router:v0.1.0`。如果镜像位于私有镜像仓库中，请创建一个镜像拉取密钥并将 `imagePullSecrets` 添加到 Pod 模板中。

  ```text
  pkg.flytiger-eco.com/docker_release/llm:sdk2.2.0-pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.17-py312-20261001
  ```

SGLang 镜像通过 `/server_info` 暴露 `disaggregation_mode` 和 `disaggregation_bootstrap_port`；sgl-router 读取这些字段以区分预填充和解码并找到 bootstrap 端口。

- 该镜像基于 SGLang 0.5.17，启动时安装 `apache-tvm-ffi` 和 `z3-solver`；Pod 需要安装这些软件包的权限，或者镜像必须包含它们。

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
  name: model-pull-deepseek-v4-pro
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
            --model "<deepseek-v4-pro-0813-model-id>" \
            --local_dir /mnt/models/deepseek-v4-pro/main \
            --max-workers 8
          ls -la /mnt/models/deepseek-v4-pro/main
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
kubectl wait --for=condition=complete job/model-pull-deepseek-v4-pro -n ppu --timeout=7200s
kubectl logs job/model-pull-deepseek-v4-pro -n ppu
kubectl delete job model-pull-deepseek-v4-pro -n ppu
```

如果权重已存储在对象存储或宿主机文件系统中，请使用现有机制将它们同步到 PVC 上的 `/mnt/models/deepseek-v4-pro/main`，无需再使用此 Job。

## 3. 部署推理服务

先使用聚合拓扑验证 DeepSeek V4 Pro (0813)、镜像、PPU 插件和 PVC。需要独立扩缩预填充和解码时，再部署 PD 分离拓扑。

### 3.1 聚合部署

在聚合拓扑中，单个 `sglang` 角色在 8 个 PPU 上使用 TP8 运行预填充和解码。不要在该模型的单节点命令中添加 `--ep-size` 或 `--moe-a2a-backend deepep`；本指南中经过验证的配置省略了它们。

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: deepseek-v4-pro-agg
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
            model: deepseek-v4-pro-0813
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
                    rbg.workloads.x-k8s.io/group-name: deepseek-v4-pro-agg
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
                --port 8999 \
                --disable-radix-cache \
                --trust-remote-code \
                --model-path /mnt/models/deepseek-v4-pro/main \
                --served-model-name deepseek-v4-pro-0813 \
                --tp-size 8 \
                --mem-fraction-static 0.90 \
                --dist-timeout 3600 \
                --watchdog-timeout 3600 \
                --enable-deepseek-v4-fp4-indexer \
                --disable-custom-all-reduce \
                --page-size 64 \
                --disable-shared-experts-fusion \
                --enable-nsa-prefill-context-parallel \
                --nsa-prefill-cp-mode round-robin-split \
                --kv-cache-dtype fp8_e4m3 \
                --chunked-prefill-size 19968 \
                --skip-server-warmup \
                --cuda-graph-max-bs 8 \
                --max-running-requests 1
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: LD_LIBRARY_PATH
              value: /usr/local/lib/python3.12/site-packages/z3/lib
            - name: PYTORCH_CUDA_ALLOC_CONF
              value: expandable_segments:True
            - name: DG_USE_MOE_DYNAMIC_TILE
              value: '1'
            - name: HGGC_EMBEDDED_COPY_THRESHOLD
              value: '0x10000'
            - name: NCCL_CUMEM_ENABLE
              value: '1'
            - name: NCCL_MNNVL_ENABLE
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '512'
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
              containerPort: 8999
              protocol: TCP
              hostPort: 8999
            resources:
              requests:
                cpu: '160'
                memory: 1600Gi
                t-head.cn/ppu: '8'
              limits:
                cpu: '240'
                memory: 2000Gi
                t-head.cn/ppu: '8'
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

```

将清单保存为 `agg.yaml` 并部署：

```bash
kubectl apply --server-side -f agg.yaml
kubectl wait --for=condition=Ready \
  rbg/deepseek-v4-pro-agg \
  -n ppu --timeout=3600s
```

### 3.2 使用 SGLang Router 部署 PD 分离服务

在 PD 分离拓扑中，预填充和解码作为单独的角色运行，并具有 TP8 和 `mooncake_tcp` KV 传输。sgl-router 通过 RBG 无头 Service DNS 和静态 `--worker-urls` 连接预填充和解码 Pod。

关键配置说明：

- **不要添加 EP 或 DeepEP 标志**：经过验证的 DeepSeek V4 Pro 0813 命令使用 TP8，不带 `--ep-size` 和 `--moe-a2a-backend deepep`；添加它们会导致加载不稳定并以退出码 137 退出。
- **不要在 PD 中启用上下文并行**：预填充和解码都省略 `--enable-nsa-prefill-context-parallel` 和 `--nsa-prefill-cp-mode`；将它们排除在外可以避免 KV 传输失败。
- **传输后端是 `mooncake_tcp`**：这是经过验证的最小可用链路。原始验证中，Mooncake RDMA 出现 KV 传输失败；生产环境的 RDMA 配置需要单独调试。
- **资源**：两个 PD 角色都请求 8 个 PPU、`rdma/hca: 1` 和 1600Gi/2000Gi 内存。
- **KV 事件**通过 `--kv-events-config` 启用，供 sgl-router 的 `cache_aware` 策略使用。
- **路由器发现**使用静态 `--worker-urls` 指向 RBG 无头 Service DNS 名称，无需额外的 worker Service 或 ServiceAccount/RBAC。

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: deepseek-v4-pro-pd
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
            model: deepseek-v4-pro-0813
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
                    rbg.workloads.x-k8s.io/group-name: deepseek-v4-pro-pd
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
                --model-path /mnt/models/deepseek-v4-pro/main \
                --served-model-name deepseek-v4-pro-0813 \
                --tp-size 8 \
                --mem-fraction-static 0.85 \
                --dist-timeout 3600 \
                --watchdog-timeout 3600 \
                --enable-deepseek-v4-fp4-indexer \
                --disable-custom-all-reduce \
                --page-size 64 \
                --disable-shared-experts-fusion \
                --kv-cache-dtype fp8_e4m3 \
                --chunked-prefill-size 9984 \
                --skip-server-warmup \
                --cuda-graph-max-bs 8 \
                --max-running-requests 1 \
                --disaggregation-mode prefill \
                --disaggregation-transfer-backend mooncake_tcp \
                --disaggregation-bootstrap-port 8998 \
                --kv-events-config='{"publisher":"zmq","endpoint":"tcp://*:5557","topic":"kv"}'
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: LD_LIBRARY_PATH
              value: /usr/local/lib/python3.12/site-packages/z3/lib
            - name: PYTORCH_CUDA_ALLOC_CONF
              value: expandable_segments:True
            - name: DG_USE_MOE_DYNAMIC_TILE
              value: '1'
            - name: HGGC_EMBEDDED_COPY_THRESHOLD
              value: '0x10000'
            - name: NCCL_CUMEM_ENABLE
              value: '1'
            - name: NCCL_MNNVL_ENABLE
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '512'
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
                cpu: '160'
                memory: 1600Gi
                t-head.cn/ppu: '8'
                rdma/hca: '1'
              limits:
                cpu: '240'
                memory: 2000Gi
                t-head.cn/ppu: '8'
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
            model: deepseek-v4-pro-0813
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
                    rbg.workloads.x-k8s.io/group-name: deepseek-v4-pro-pd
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
                --model-path /mnt/models/deepseek-v4-pro/main \
                --served-model-name deepseek-v4-pro-0813 \
                --tp-size 8 \
                --mem-fraction-static 0.85 \
                --dist-timeout 3600 \
                --watchdog-timeout 3600 \
                --enable-deepseek-v4-fp4-indexer \
                --disable-custom-all-reduce \
                --page-size 64 \
                --disable-shared-experts-fusion \
                --kv-cache-dtype fp8_e4m3 \
                --chunked-prefill-size 9984 \
                --skip-server-warmup \
                --cuda-graph-max-bs 8 \
                --max-running-requests 1 \
                --disaggregation-mode decode \
                --disaggregation-transfer-backend mooncake_tcp \
                --kv-events-config='{"publisher":"zmq","endpoint":"tcp://*:5558","topic":"kv"}'
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: LD_LIBRARY_PATH
              value: /usr/local/lib/python3.12/site-packages/z3/lib
            - name: PYTORCH_CUDA_ALLOC_CONF
              value: expandable_segments:True
            - name: DG_USE_MOE_DYNAMIC_TILE
              value: '1'
            - name: HGGC_EMBEDDED_COPY_THRESHOLD
              value: '0x10000'
            - name: NCCL_CUMEM_ENABLE
              value: '1'
            - name: NCCL_MNNVL_ENABLE
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '512'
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
                cpu: '160'
                memory: 1600Gi
                t-head.cn/ppu: '8'
                rdma/hca: '1'
              limits:
                cpu: '240'
                memory: 2000Gi
                t-head.cn/ppu: '8'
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
            model: deepseek-v4-pro-0813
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
            - deepseek-v4-pro-0813
            - --tokenizer-path
            - /mnt/models/deepseek-v4-pro/main/tokenizer.json
            - --policy
            - cache_aware
            - --worker-urls
            - http://deepseek-v4-pro-pd-prefill-0.s-deepseek-v4-pro-pd-prefill:8999
            - http://deepseek-v4-pro-pd-decode-0.s-deepseek-v4-pro-pd-decode:8997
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
  rbg/deepseek-v4-pro-pd \
  -n ppu --timeout=3600s
```

在预填充和解码都就绪并注册之前，路由器保持未就绪状态。

## 4. 冒烟测试

### 4.1 聚合冒烟测试

检查 RBG 和 Pod 状态：

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=deepseek-v4-pro-agg -o wide

kubectl get rbg deepseek-v4-pro-agg -n ppu
```

检查健康状态和模型列表：

```bash
kubectl exec -n ppu deepseek-v4-pro-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu deepseek-v4-pro-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/v1/models
```

发送实际推理请求：

```bash
kubectl exec -n ppu deepseek-v4-pro-agg-sglang-0 -c sglang -- \
  curl -sS http://127.0.0.1:8999/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "deepseek-v4-pro-0813",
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
GET /v1/models      -> HTTP/1.1 200 OK with model id "deepseek-v4-pro-0813"
POST /v1/chat/...   -> HTTP/1.1 200 OK with generated text
```

### 4.2 PD 冒烟测试

检查预填充、解码和路由器是否存在并就绪：

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=deepseek-v4-pro-pd -o wide

kubectl get rbg deepseek-v4-pro-pd -n ppu
```

检查预填充和解码的健康状态：

```bash
kubectl exec -n ppu deepseek-v4-pro-pd-prefill-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu deepseek-v4-pro-pd-decode-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8997/health
```

通过 `s-deepseek-v4-pro-pd-router` Service 检查路由器：

```bash
kubectl exec -n ppu deepseek-v4-pro-pd-prefill-0 -c sglang -- \
  curl -sS -i http://s-deepseek-v4-pro-pd-router:8000/readyz

kubectl exec -n ppu deepseek-v4-pro-pd-prefill-0 -c sglang -- \
  curl -sS -i http://s-deepseek-v4-pro-pd-router:8000/v1/models
```

通过路由器发送实际推理请求：

```bash
kubectl exec -n ppu deepseek-v4-pro-pd-prefill-0 -c sglang -- \
  curl -sS http://s-deepseek-v4-pro-pd-router:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "deepseek-v4-pro-0813",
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
Router /v1/models    -> HTTP/1.1 200 OK with model id "deepseek-v4-pro-0813"
Router /v1/chat/...  -> HTTP/1.1 200 OK with generated text
```

检查角色日志：

```bash
kubectl logs -n ppu deepseek-v4-pro-pd-prefill-0 -c sglang --tail=100
kubectl logs -n ppu deepseek-v4-pro-pd-decode-0 -c sglang --tail=100
kubectl logs -n ppu deepseek-v4-pro-pd-router-0 -c router --tail=100
```

转发路由器 Pod 的端口，以便在本地测试：

```bash
kubectl port-forward -n ppu pod/deepseek-v4-pro-pd-router-0 8000:8000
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
- `mooncake_tcp` 是最小可用的 KV 传输路径，不一定是最优的。切换到 Mooncake RDMA 前，请验证 RDMA 会话和网络策略。
- 路由器的版本与 SGLang 分开。该清单使用静态 `--worker-urls`；如果更改 RBG/角色名称或副本数，请更新路由器参数。
