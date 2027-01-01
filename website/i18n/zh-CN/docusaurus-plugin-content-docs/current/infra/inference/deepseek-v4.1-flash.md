---
sidebar_position: 5
title: DeepSeek V4.1 Flash
description: 使用 RBG 在 PPU 上部署 DeepSeek V4.1 Flash，支持聚合和 PD 分离两种模式。
---

# DeepSeek V4.1 Flash

本指南使用 [RoleBasedGroup (RBG)](./rbg.md) 和 SGLang 在 PPU 节点上部署 [DeepSeek V4.1 Flash](https://www.deepseek.com/)，并介绍以下两种拓扑：

| 拓扑 | 角色 | 入口 | PPU |
| --- | --- | --- | --- |
| 聚合 | `sglang` | SGLang HTTP 端口 `8999` | 4 |
| PD 分离 (1P1D) | `prefill`, `decode`, `router` | sgl-router HTTP 端口 `8000` | 8 |

这些示例使用命名空间 `ppu`、PVC `model-pvc` 和模型路径 `/mnt/models/deepseek-v4.1-flash`。请根据你的环境替换这些值。所有操作均使用 `kubectl`。

## 1. 前置条件

开始前，请准备以下资源：

- **Kubernetes 集群**：Kubernetes 1.24 或更高版本，并可使用 `kubectl` 访问集群。
- **RBG**：已安装 RBG，并使用 `workloads.x-k8s.io/v1alpha2` API。确认 CRD 存在：

  ```bash
  kubectl get crd rolebasedgroups.workloads.x-k8s.io
  ```

- **PPU 设备**：节点上有足够的 PPU 资源可用。聚合拓扑在一个 Pod 中需要 4 个 PPU，1P1D 拓扑的预填充需要 4 个 PPU，解码需要 4 个 PPU。如果 PPU 节点设置了标签或污点，请相应添加 `nodeSelector` 或 `tolerations`。
- **模型 PVC**：名为 `model-pvc` 的 PersistentVolumeClaim 必须在模型下载期间可写，并可被所有服务 Pod 读取。使用 ReadWriteMany 或等效的共享存储进行 PD 分离，因为预填充和解码可能在不同的节点上运行。PVC 容量必须能够容纳完整的 DeepSeek V4.1 Flash 权重。
- **RDMA 和宿主机网络（仅 PD 分离）**：预填充和解码节点必须提供 RDMA 设备，并且集群必须公开 `rdma/hca` 资源。RDMA 工作负载使用 `hostNetwork: true`，因此节点上的侦听端口必须空闲。本指南使用固定端口而不是 RBG 的端口分配器：
  - 预填充：HTTP `8999`、bootstrap `8998`、KV 事件 `5557`
  - 解码：HTTP `8997`、KV 事件 `5558`
  - 路由器：HTTP `8000`

相同角色的 Pod 使用 `podAntiAffinity` 避免调度到同一节点，而 预填充和解码 可以共享节点，因为它们的端口不同。规划集群的宿主机端口并确保其他工作负载不会使用相同的端口。这些示例使用 `mlx5_bond_0` 到 `mlx5_bond_3`，请根据你的环境调整设备列表和资源名称。网络策略必须允许预填充、解码、bootstrap 和 KV 事件端口在 Pod 之间通信。
- **容器镜像**：服务 Pod 可以拉取下面的 SGLang 镜像或其副本，路由器可以拉取 `lmsysorg/sgl-router:v0.1.0`。如果镜像位于私有镜像仓库中，请创建一个镜像拉取密钥并将 `imagePullSecrets` 添加到 Pod 模板中。

  ```text
  pkg.flytiger-eco.com/docker_tmp/llm:pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.18-py312-dpsk-v41-20260930
  ```

SGLang 镜像通过 `/server_info` 暴露 `disaggregation_mode` 和 `disaggregation_bootstrap_port`；sgl-router 读取这些字段以区分预填充和解码并找到 bootstrap 端口。

为部署创建专用命名空间：

```bash
kubectl create namespace ppu
```

## 2. 将 DeepSeek V4.1 Flash 下载到 PVC

确认 PVC 存在并且已绑定：

```bash
kubectl get pvc model-pvc -n ppu
```

以下 Job 使用 ModelScope 将 DeepSeek V4.1 Flash 直接下载到 PVC。从交付清单中获取 DeepSeek V4.1 Flash 模型 ID 和修订版本，并在应用该 Job 前替换占位符。

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: model-pull-deepseek
  namespace: ppu
spec:
  backoffLimit: 0
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: downloader
          image: modelscope-registry.cn-hangzhou.cr.aliyuncs.com/modelscope-repo/modelscope:ubuntu22.04-py311-torch2.3.1-1.33.0
          command: ["sh", "-c"]
          args:
            - |
              set -eu
              modelscope download \
                --model "<deepseek-v4.1-flash-model-id>" \
                --local_dir /mnt/models/deepseek-v4.1-flash \
                --max-workers 8
              ls -la /mnt/models/deepseek-v4.1-flash
          volumeMounts:
            - name: model-storage
              mountPath: /mnt/models
      volumes:
        - name: model-storage
          persistentVolumeClaim:
            claimName: model-pvc
```

将清单保存为 `model-pull-job.yaml` 并运行：

```bash
kubectl apply -f model-pull-job.yaml
kubectl wait --for=condition=complete job/model-pull-deepseek \
  -n ppu --timeout=7200s
kubectl logs job/model-pull-deepseek -n ppu
```

确认日志列出了 `config.json`、分词器文件和模型权重文件。清理已完成的 Job：

```bash
kubectl delete job model-pull-deepseek -n ppu
```

如果 DeepSeek V4.1 Flash 已存储在对象存储或宿主机文件系统中，请使用现有机制将模型同步到相同的 PVC 路径，无需再使用此 Job。保持目录结构完整，并确保 Pod 路径 `/mnt/models/deepseek-v4.1-flash` 直接包含模型文件。

## 3. 部署推理服务

先使用聚合拓扑验证 DeepSeek V4.1 Flash、镜像、PPU 插件和 PVC。需要独立扩缩预填充和解码时，再部署 PD 分离拓扑。

### 3.1 聚合部署

在聚合拓扑中，单个 `sglang` 角色在一个进程中运行预填充和解码，并在 4 个 PPU 之间进行张量并行。Pod 使用 `hostNetwork: true` 并侦听固定端口 `8999`。

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: deepseek-v41-flash-agg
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
              model: deepseek-v4.1-flash
              deployment-type: aggregated
          spec:
            hostNetwork: true
            dnsPolicy: ClusterFirstWithHostNet
            affinity:
              podAntiAffinity:
                requiredDuringSchedulingIgnoredDuringExecution:
                  - labelSelector:
                      matchLabels:
                        rbg.workloads.x-k8s.io/group-name: deepseek-v41-flash-agg
                        component: sglang
                    topologyKey: kubernetes.io/hostname
            containers:
              - name: sglang
                image: pkg.flytiger-eco.com/docker_tmp/llm:pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.18-py312-dpsk-v41-20260930
                imagePullPolicy: IfNotPresent
                command:
                  - python3
                  - -m
                  - sglang.launch_server
                  - --host=0.0.0.0
                  - --port=8999
                  - --model-path=/mnt/models/deepseek-v4.1-flash
                  - --served-model-name=deepseek-v4.1-flash
                  - --trust-remote-code
                  - --enable-metrics
                  - --enable-cache-report
                  - --tp-size=4
                  - --mem-fraction-static=0.85
                  - --context-length=1048576
                  - --max-running-requests=8
                env:
                  - name: POD_IP
                    valueFrom:
                      fieldRef:
                        fieldPath: status.podIP
                  - name: NCCL_CUMEM_ENABLE
                    value: "1"
                  - name: NCCL_MNNVL_ENABLE
                    value: "1"
                  - name: SGLANG_WARMUP_TIMEOUT
                    value: "3600"
                ports:
                  - name: http
                    containerPort: 8999
                    hostPort: 8999
                    protocol: TCP
                resources:
                  requests:
                    cpu: "96"
                    memory: 512Gi
                    t-head.cn/ppu: "4"
                  limits:
                    cpu: "192"
                    memory: 768Gi
                    t-head.cn/ppu: "4"
                readinessProbe:
                  httpGet:
                    path: /health
                    port: 8999
                  periodSeconds: 10
                  failureThreshold: 60
                volumeMounts:
                  - name: models
                    mountPath: /mnt/models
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
```

将清单保存为 `agg.yaml` 并部署：

```bash
kubectl apply --server-side -f agg.yaml
kubectl wait --for=condition=Ready \
  rbg/deepseek-v41-flash-agg \
  -n ppu --timeout=3600s
```

首次加载模型可能需要几分钟。`/health` 返回成功后，Pod 进入就绪状态。

### 3.2 使用 SGLang Router 部署 PD 分离服务

在 PD 分离拓扑中，预填充和解码以不同的角色运行，sgl-router 连接它们。路由器使用 `cache_aware` 策略并公开面向客户端的 HTTP 端点。

<svg viewBox="0 0 820 250" width="100%" role="img" aria-label="PD disaggregated inference topology: client sends requests to sgl-router, which routes to 预填充 and 解码; 预填充 transfers KV cache to 解码 over RDMA">
  <defs>
    <marker id="pd-arrow" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto">
      <path d="M 0 0 L 10 5 L 0 10 z" fill="#345779" />
    </marker>
  </defs>

  <rect x="20" y="90" width="130" height="64" rx="10" fill="#f5f7fa" stroke="#345779" strokeWidth="1.5" />
  <text x="85" y="117" textAnchor="middle" fontSize="14" fontWeight="600" fill="#172b4d">客户端</text>
  <text x="85" y="136" textAnchor="middle" fontSize="11" fill="#4a5a6a">HTTP 请求</text>

  <rect x="210" y="90" width="150" height="64" rx="10" fill="#eaf3fb" stroke="#345779" strokeWidth="1.5" />
  <text x="285" y="117" textAnchor="middle" fontSize="14" fontWeight="600" fill="#172b4d">sgl-router</text>
  <text x="285" y="136" textAnchor="middle" fontSize="11" fill="#4a5a6a">:8000, cache_aware</text>

  <rect x="460" y="30" width="160" height="64" rx="10" fill="#e8f5ef" stroke="#46826a" strokeWidth="1.5" />
  <text x="540" y="57" textAnchor="middle" fontSize="14" fontWeight="600" fill="#234d3c">预填充</text>
  <text x="540" y="76" textAnchor="middle" fontSize="11" fill="#4a5a6a">4 PPU, :8999 / :8998</text>

  <rect x="460" y="156" width="160" height="64" rx="10" fill="#e8f5ef" stroke="#46826a" strokeWidth="1.5" />
  <text x="540" y="183" textAnchor="middle" fontSize="14" fontWeight="600" fill="#234d3c">解码</text>
  <text x="540" y="202" textAnchor="middle" fontSize="11" fill="#4a5a6a">4 PPU, :8997</text>

  <line x1="150" y1="122" x2="202" y2="122" stroke="#345779" strokeWidth="1.5" markerEnd="url(#pd-arrow)" />
  <path d="M 360 114 C 410 114, 410 62, 452 62" fill="none" stroke="#345779" strokeWidth="1.5" markerEnd="url(#pd-arrow)" />
  <path d="M 360 130 C 410 130, 410 188, 452 188" fill="none" stroke="#345779" strokeWidth="1.5" markerEnd="url(#pd-arrow)" />
  <line x1="540" y1="94" x2="540" y2="148" stroke="#46826a" strokeWidth="1.5" markerEnd="url(#pd-arrow)" />
  <text x="555" y="125" fontSize="11" fill="#234d3c">通过 RDMA 传输 KV 缓存</text>
</svg>

关键配置说明：

- **预填充和解码**使用 `hostNetwork: true`，因为 Mooncake 通过 RDMA 传输 KV。它们使用固定端口，`podAntiAffinity` 防止同一角色的两个 Pod 共享一个节点。
- **sgl-router 通过 RBG 无头 Service DNS (`--worker-urls`) 使用静态 worker URL**，因此不需要额外的 worker Service、ServiceAccount 或 RBAC。URL 指向使用固定端口的预填充和解码 Pod。
- **sgl-router 从每个 worker 读取 `/server_info`**，用于识别预填充和解码并获取预填充 bootstrap 端口，因此路由器不需要 `--pd-disaggregation` 或静态 bootstrap 端口参数。
- **KV 事件**通过 `--kv-events-config` 启用，因此路由器可以为 `cache_aware` 构建其前缀树。路由器以只读方式挂载模型 PVC，并从模型目录中读取分词器。
- **路由器启动顺序**使用 `dependencies: ["prefill", "decode"]`，因此路由器在两个引擎角色都就绪后启动。
- **客户端**通过路由器的 RBG 无头 Service DNS（或端口转发）发送请求，不要直接请求预填充或解码。

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: deepseek-v41-flash-pd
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
              model: deepseek-v4.1-flash
              deployment-type: pd-1p1d
          spec:
            hostNetwork: true
            dnsPolicy: ClusterFirstWithHostNet
            affinity:
              podAntiAffinity:
                requiredDuringSchedulingIgnoredDuringExecution:
                  - labelSelector:
                      matchLabels:
                        rbg.workloads.x-k8s.io/group-name: deepseek-v41-flash-pd
                        component: prefill
                    topologyKey: kubernetes.io/hostname
            containers:
              - name: sglang
                image: pkg.flytiger-eco.com/docker_tmp/llm:pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.18-py312-dpsk-v41-20260930
                imagePullPolicy: IfNotPresent
                command:
                  - python3
                  - -m
                  - sglang.launch_server
                  - --host=0.0.0.0
                  - --port=8999
                  - --model-path=/mnt/models/deepseek-v4.1-flash
                  - --served-model-name=deepseek-v4.1-flash
                  - --trust-remote-code
                  - --enable-metrics
                  - --enable-cache-report
                  - --tp-size=4
                  - --mem-fraction-static=0.85
                  - --context-length=1048576
                  - --max-running-requests=8
                  - --disaggregation-mode=prefill
                  - --disaggregation-bootstrap-port=8998
                  - --disaggregation-transfer-backend=mooncake
                  - --disaggregation-ib-device=mlx5_bond_0,mlx5_bond_1,mlx5_bond_2,mlx5_bond_3
                  - --kv-events-config={"publisher":"zmq","endpoint":"tcp://*:5557","topic":"kv"}
                env:
                  - name: POD_IP
                    valueFrom:
                      fieldRef:
                        fieldPath: status.podIP
                  - name: NCCL_CUMEM_ENABLE
                    value: "1"
                  - name: NCCL_MNNVL_ENABLE
                    value: "1"
                  - name: SGLANG_WARMUP_TIMEOUT
                    value: "3600"
                  - name: MC_LOG_LEVEL
                    value: WARN
                  - name: MC_NUM_QP_PER_EP
                    value: "4"
                ports:
                  - name: http
                    containerPort: 8999
                    hostPort: 8999
                    protocol: TCP
                  - name: bootstrap
                    containerPort: 8998
                    hostPort: 8998
                    protocol: TCP
                  - name: kv-events
                    containerPort: 5557
                    hostPort: 5557
                    protocol: TCP
                resources:
                  requests:
                    cpu: "96"
                    memory: 512Gi
                    t-head.cn/ppu: "4"
                    rdma/hca: "1"
                  limits:
                    cpu: "192"
                    memory: 768Gi
                    t-head.cn/ppu: "4"
                    rdma/hca: "1"
                readinessProbe:
                  httpGet:
                    path: /health
                    port: 8999
                  periodSeconds: 10
                  failureThreshold: 60
                volumeMounts:
                  - name: models
                    mountPath: /mnt/models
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

    - name: decode
      replicas: 1
      standalonePattern:
        template:
          metadata:
            labels:
              app: sglang-inference
              component: decode
              model: deepseek-v4.1-flash
              deployment-type: pd-1p1d
          spec:
            hostNetwork: true
            dnsPolicy: ClusterFirstWithHostNet
            affinity:
              podAntiAffinity:
                requiredDuringSchedulingIgnoredDuringExecution:
                  - labelSelector:
                      matchLabels:
                        rbg.workloads.x-k8s.io/group-name: deepseek-v41-flash-pd
                        component: decode
                    topologyKey: kubernetes.io/hostname
            containers:
              - name: sglang
                image: pkg.flytiger-eco.com/docker_tmp/llm:pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.18-py312-dpsk-v41-20260930
                imagePullPolicy: IfNotPresent
                command:
                  - python3
                  - -m
                  - sglang.launch_server
                  - --host=0.0.0.0
                  - --port=8997
                  - --model-path=/mnt/models/deepseek-v4.1-flash
                  - --served-model-name=deepseek-v4.1-flash
                  - --trust-remote-code
                  - --enable-metrics
                  - --enable-cache-report
                  - --tp-size=4
                  - --mem-fraction-static=0.85
                  - --context-length=1048576
                  - --max-running-requests=8
                  - --disaggregation-mode=decode
                  - --disaggregation-transfer-backend=mooncake
                  - --disaggregation-ib-device=mlx5_bond_0,mlx5_bond_1,mlx5_bond_2,mlx5_bond_3
                  - --kv-events-config={"publisher":"zmq","endpoint":"tcp://*:5558","topic":"kv"}
                env:
                  - name: POD_IP
                    valueFrom:
                      fieldRef:
                        fieldPath: status.podIP
                  - name: NCCL_CUMEM_ENABLE
                    value: "1"
                  - name: NCCL_MNNVL_ENABLE
                    value: "1"
                  - name: SGLANG_WARMUP_TIMEOUT
                    value: "3600"
                  - name: MC_LOG_LEVEL
                    value: WARN
                  - name: MC_NUM_QP_PER_EP
                    value: "4"
                ports:
                  - name: http
                    containerPort: 8997
                    hostPort: 8997
                    protocol: TCP
                  - name: kv-events
                    containerPort: 5558
                    hostPort: 5558
                    protocol: TCP
                resources:
                  requests:
                    cpu: "96"
                    memory: 512Gi
                    t-head.cn/ppu: "4"
                    rdma/hca: "1"
                  limits:
                    cpu: "192"
                    memory: 768Gi
                    t-head.cn/ppu: "4"
                    rdma/hca: "1"
                readinessProbe:
                  httpGet:
                    path: /health
                    port: 8997
                  periodSeconds: 10
                  failureThreshold: 60
                volumeMounts:
                  - name: models
                    mountPath: /mnt/models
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

    - name: router
      replicas: 1
      dependencies: ["prefill", "decode"]
      standalonePattern:
        template:
          metadata:
            labels:
              app: sglang-router
              component: router
              model: deepseek-v4.1-flash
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
                  - "8000"
                  - --model-id
                  - deepseek-v4.1-flash
                  - --tokenizer-path
                  - /mnt/models/deepseek-v4.1-flash/tokenizer.json
                  - --policy
                  - cache_aware
                  - --worker-urls
                  - http://deepseek-v41-flash-pd-prefill-0.s-deepseek-v41-flash-pd-prefill:8999
                  - http://deepseek-v41-flash-pd-decode-0.s-deepseek-v41-flash-pd-decode:8997
                  - --stale-request-timeout-secs
                  - "3600"
                ports:
                  - name: http
                    containerPort: 8000
                    protocol: TCP
                resources:
                  requests:
                    cpu: "8"
                    memory: 16Gi
                  limits:
                    cpu: "16"
                    memory: 32Gi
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
                  initialDelaySeconds: 30
                  periodSeconds: 30
                  failureThreshold: 10
                volumeMounts:
                  - name: models
                    mountPath: /mnt/models
                    readOnly: true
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
  rbg/deepseek-v41-flash-pd \
  -n ppu --timeout=3600s
```

在预填充和解码都就绪并注册之前，路由器保持未就绪状态。

## 4. 冒烟测试

### 4.1 聚合冒烟测试

检查 RBG 和 Pod 状态：

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=deepseek-v41-flash-agg -o wide

kubectl get rbg deepseek-v41-flash-agg -n ppu
```

检查健康状态和模型列表：

```bash
kubectl exec -n ppu deepseek-v41-flash-agg-sglang-0 \
  -c sglang -- curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu deepseek-v41-flash-agg-sglang-0 \
  -c sglang -- curl -sS -i http://127.0.0.1:8999/v1/models
```

发送实际推理请求：

```bash
kubectl exec -n ppu deepseek-v41-flash-agg-sglang-0 \
  -c sglang -- curl -sS http://127.0.0.1:8999/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "deepseek-v4.1-flash",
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
GET /v1/models      -> HTTP/1.1 200 OK with model id "deepseek-v4.1-flash"
POST /v1/chat/...   -> HTTP/1.1 200 OK with generated text
```

### 4.2 PD 冒烟测试

检查预填充、解码和路由器是否存在并就绪：

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=deepseek-v41-flash-pd -o wide

kubectl get rbg deepseek-v41-flash-pd -n ppu
```

检查预填充和解码的健康状态：

```bash
kubectl exec -n ppu deepseek-v41-flash-pd-prefill-0 \
  -c sglang -- curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu deepseek-v41-flash-pd-decode-0 \
  -c sglang -- curl -sS -i http://127.0.0.1:8997/health
```

通过 RBG 无头 Service `s-deepseek-v41-flash-pd-router` 检查路由器：

```bash
kubectl exec -n ppu deepseek-v41-flash-pd-prefill-0 \
  -c sglang -- curl -sS -i http://s-deepseek-v41-flash-pd-router:8000/readyz

kubectl exec -n ppu deepseek-v41-flash-pd-prefill-0 \
  -c sglang -- curl -sS -i http://s-deepseek-v41-flash-pd-router:8000/v1/models
```

通过路由器发送实际推理请求：

```bash
kubectl exec -n ppu deepseek-v41-flash-pd-prefill-0 \
  -c sglang -- curl -sS http://s-deepseek-v41-flash-pd-router:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "deepseek-v4.1-flash",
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
Router /v1/models    -> HTTP/1.1 200 OK with model id "deepseek-v4.1-flash"
Router /v1/chat/...  -> HTTP/1.1 200 OK with generated text
```

检查各角色日志，确认请求经过两个角色且 KV 传输成功：

```bash
kubectl logs -n ppu deepseek-v41-flash-pd-prefill-0 -c sglang --tail=100
kubectl logs -n ppu deepseek-v41-flash-pd-decode-0 -c sglang --tail=100
kubectl logs -n ppu deepseek-v41-flash-pd-router-0 -c router --tail=100
```

你还可以转发路由器 Pod 的端口，并从工作站进行测试：

```bash
kubectl port-forward -n ppu pod/deepseek-v41-flash-pd-router-0 8000:8000

curl http://127.0.0.1:8000/v1/models
```

## 清理资源

验证完成后删除 RBG 对象：

```bash
kubectl delete -f agg.yaml --ignore-not-found
kubectl delete -f pd-1p1d.yaml --ignore-not-found
```

仅当不再需要 DeepSeek V4.1 Flash 权重时才删除命名空间和 PVC。

## 运维说明

- 更改 SGLang 版本、PPU 运行时、模型量化或启动参数会使冒烟测试结果无效。每次更改后都要重新运行聚合和 PD 两种冒烟测试。
- 启动参数发生变化时，删除并重新创建 RBG，不要依赖原地更新。
- 模型 PVC 用于存储 DeepSeek V4.1 Flash 权重。如果运行时写入 DeepGEMM 或 JIT 缓存，请挂载单独的可写卷并将缓存目录指向它。
- 对于 `hostNetwork: true`，引擎端口是节点级资源。规划并记录 PPU 节点的端口分配，避免端口与其他工作负载重叠，并在将角色扩展为多个副本时保留 `podAntiAffinity` 规则。
- sgl-router 的版本与 SGLang 分开。该清单使用静态 `--worker-urls`；如果更改 RBG 名称、角色名称或副本数，请更新路由器参数。
- 对于生产流量，请分别调整预填充和解码的规模，并使用实际输入长度、输出长度和并发量验证 P/D 比例。
