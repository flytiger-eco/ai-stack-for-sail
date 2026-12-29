---
sidebar_position: 5
title: DeepSeek V4.1 Flash
description: Deploy DeepSeek V4.1 Flash on PPU with RBG in aggregated and PD-disaggregated modes.
---

# DeepSeek V4.1 Flash

This guide deploys [DeepSeek V4.1 Flash](https://www.deepseek.com/) on PPU nodes
with [RoleBasedGroup (RBG)](./rbg.md) and SGLang. It covers two topologies for
this model:

| Topology | Roles | Entry point | PPU |
| --- | --- | --- | --- |
| Aggregated | `sglang` | SGLang HTTP port `8999` | 4 |
| PD disaggregated (1P1D) | `prefill`, `decode`, `router` | sgl-router HTTP port `8000` | 8 |

The examples use namespace `ppu`, PVC `model-pvc`, and model path
`/mnt/models/deepseek-v4.1-flash`. Replace these values with your own
environment settings. All operations use `kubectl`.

## 1. Prerequisites

Prepare the following before you begin:

- **Kubernetes cluster**: Kubernetes 1.24 or later with `kubectl` access.
- **RBG**: RBG installed with the `workloads.x-k8s.io/v1alpha2` API. Confirm the
  CRD is present:

  ```bash
  kubectl get crd rolebasedgroups.workloads.x-k8s.io
  ```

- **PPU devices**: enough PPU resources are available on the nodes. The
  aggregated topology needs 4 PPUs in one Pod, and the 1P1D topology needs 4
  PPUs for Prefill plus 4 PPUs for Decode. Add `nodeSelector` or `tolerations`
  if PPU nodes are labeled or tainted.
- **A model PVC**: a PersistentVolumeClaim named `model-pvc` that is writable
  during model download and readable by every serving Pod. Use a ReadWriteMany
  or equivalent shared storage for PD disaggregation because Prefill and Decode
  may run on different nodes. The capacity must hold the full DeepSeek V4.1
  Flash weights.
- **RDMA and host networking (PD disaggregation only)**: RDMA devices are
  available on Prefill and Decode nodes, and the cluster exposes the `rdma/hca`
  resource. RDMA workloads use `hostNetwork: true`, so the listening ports must
  be free on the nodes. This guide uses fixed ports instead of RBG's port
  allocator:
  - Prefill: HTTP `8999`, bootstrap `8998`, KV events `5557`
  - Decode: HTTP `8997`, KV events `5558`
  - Router: HTTP `8000`

  Same-role Pods use `podAntiAffinity` to avoid sharing a node, while Prefill
  and Decode can share a node because their ports are distinct. Plan the host
  ports for the cluster and make sure other workloads do not use the same ports.
  The examples use `mlx5_bond_0` through `mlx5_bond_3`; adjust the device list
  and resource names to match your environment. Network policies must allow the
  Prefill, Decode, bootstrap, and KV-event ports between Pods.
- **Container images**: the serving Pods can pull the SGLang image below, or a
  mirror of it, and the router can pull `lmsysorg/sgl-router:v0.1.0`. If an
  image is in a private registry, create an image pull secret and add
  `imagePullSecrets` to the Pod templates.

  ```text
  pkg.flytiger-eco.com/docker_tmp/llm:pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.18-py312-dpsk-v41-20260930
  ```

  The SGLang image exposes `disaggregation_mode` and
  `disaggregation_bootstrap_port` through `/server_info`; sgl-router reads these
  fields to distinguish Prefill from Decode and to find the bootstrap port.

Create a dedicated namespace for the deployment:

```bash
kubectl create namespace ppu
```

## 2. Download DeepSeek V4.1 Flash to the PVC

Confirm that the PVC exists and is bound:

```bash
kubectl get pvc model-pvc -n ppu
```

The following Job downloads DeepSeek V4.1 Flash directly into the PVC with
ModelScope. Obtain the DeepSeek V4.1 Flash model ID and revision from the
delivery manifest, and replace the placeholder before applying the Job.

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

Save the manifest as `model-pull-job.yaml` and run:

```bash
kubectl apply -f model-pull-job.yaml
kubectl wait --for=condition=complete job/model-pull-deepseek \
  -n ppu --timeout=7200s
kubectl logs job/model-pull-deepseek -n ppu
```

Confirm that the log lists `config.json`, tokenizer files, and model weight
files. Clean up the completed Job:

```bash
kubectl delete job model-pull-deepseek -n ppu
```

If DeepSeek V4.1 Flash is already stored in object storage or on a host
filesystem, sync it into the same PVC path with your existing mechanism instead
of using this Job. Keep the directory structure intact and make sure the Pod
path `/mnt/models/deepseek-v4.1-flash` contains the model files directly.

## 3. Deploy the Inference Service

Start with the aggregated topology to validate DeepSeek V4.1 Flash, the image,
PPU plugin, and PVC. Then deploy the PD-disaggregated topology when you need
separate Prefill and Decode scaling.

### 3.1 Aggregated Deployment

In the aggregated topology, a single `sglang` role runs Prefill and Decode in
one process with tensor parallelism across 4 PPUs. The Pod uses
`hostNetwork: true` and listens on fixed port `8999`.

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

Save the manifest as `agg.yaml` and deploy:

```bash
kubectl apply --server-side -f agg.yaml
kubectl wait --for=condition=Ready \
  rbg/deepseek-v41-flash-agg \
  -n ppu --timeout=3600s
```

The first model load can take several minutes. The Pod becomes Ready after
`/health` returns success.

### 3.2 PD-Disaggregated Deployment with SGLang Router

In the PD-disaggregated topology, Prefill and Decode run in separate roles, and
sgl-router connects them. The router uses the `cache_aware` policy and exposes
the client-facing HTTP endpoint.

<svg viewBox="0 0 820 250" width="100%" role="img" aria-label="PD disaggregated inference topology: client sends requests to sgl-router, which routes to Prefill and Decode; Prefill transfers KV cache to Decode over RDMA">
  <defs>
    <marker id="pd-arrow" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto">
      <path d="M 0 0 L 10 5 L 0 10 z" fill="#345779" />
    </marker>
  </defs>

  <rect x="20" y="90" width="130" height="64" rx="10" fill="#f5f7fa" stroke="#345779" strokeWidth="1.5" />
  <text x="85" y="117" textAnchor="middle" fontSize="14" fontWeight="600" fill="#172b4d">Client</text>
  <text x="85" y="136" textAnchor="middle" fontSize="11" fill="#4a5a6a">HTTP requests</text>

  <rect x="210" y="90" width="150" height="64" rx="10" fill="#eaf3fb" stroke="#345779" strokeWidth="1.5" />
  <text x="285" y="117" textAnchor="middle" fontSize="14" fontWeight="600" fill="#172b4d">sgl-router</text>
  <text x="285" y="136" textAnchor="middle" fontSize="11" fill="#4a5a6a">:8000, cache_aware</text>

  <rect x="460" y="30" width="160" height="64" rx="10" fill="#e8f5ef" stroke="#46826a" strokeWidth="1.5" />
  <text x="540" y="57" textAnchor="middle" fontSize="14" fontWeight="600" fill="#234d3c">Prefill</text>
  <text x="540" y="76" textAnchor="middle" fontSize="11" fill="#4a5a6a">4 PPU, :8999 / :8998</text>

  <rect x="460" y="156" width="160" height="64" rx="10" fill="#e8f5ef" stroke="#46826a" strokeWidth="1.5" />
  <text x="540" y="183" textAnchor="middle" fontSize="14" fontWeight="600" fill="#234d3c">Decode</text>
  <text x="540" y="202" textAnchor="middle" fontSize="11" fill="#4a5a6a">4 PPU, :8997</text>

  <line x1="150" y1="122" x2="202" y2="122" stroke="#345779" strokeWidth="1.5" markerEnd="url(#pd-arrow)" />
  <path d="M 360 114 C 410 114, 410 62, 452 62" fill="none" stroke="#345779" strokeWidth="1.5" markerEnd="url(#pd-arrow)" />
  <path d="M 360 130 C 410 130, 410 188, 452 188" fill="none" stroke="#345779" strokeWidth="1.5" markerEnd="url(#pd-arrow)" />
  <line x1="540" y1="94" x2="540" y2="148" stroke="#46826a" strokeWidth="1.5" markerEnd="url(#pd-arrow)" />
  <text x="555" y="125" fontSize="11" fill="#234d3c">KV transfer over RDMA</text>
</svg>

Key configuration details:

- **Prefill and Decode** use `hostNetwork: true` because Mooncake transfers KV
  over RDMA. They use fixed ports, with `podAntiAffinity` preventing two Pods of
  the same role from sharing a node.
- **sgl-router uses static worker URLs** through RBG headless Service DNS
  (`--worker-urls`), so no extra worker Services, ServiceAccount, or RBAC are
  needed. The URLs point at the Prefill and Decode Pods with their fixed ports.
- **sgl-router reads `/server_info`** from each worker to identify Prefill and
  Decode and to obtain the Prefill bootstrap port, so the router does not need
  `--pd-disaggregation` or a static bootstrap-port argument.
- **KV events** are enabled with `--kv-events-config` so the router can build
  its prefix tree for `cache_aware`. The router mounts the model PVC read-only
  and reads the tokenizer from the model directory.
- **Router startup order** uses `dependencies: ["prefill", "decode"]`, so the
  router starts after both engine roles are Ready.
- **Clients** send requests to the Router through its RBG headless Service DNS
  (or a port-forward), not directly to Prefill or Decode.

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

Save the manifest as `pd-1p1d.yaml` and deploy:

```bash
kubectl apply --server-side -f pd-1p1d.yaml
kubectl wait --for=condition=Ready \
  rbg/deepseek-v41-flash-pd \
  -n ppu --timeout=3600s
```

The Router stays unready until both Prefill and Decode are Ready and registered.

## 4. Smoke Test

### 4.1 Aggregated Smoke Test

Check the RBG and Pod status:

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=deepseek-v41-flash-agg -o wide

kubectl get rbg deepseek-v41-flash-agg -n ppu
```

Check health and the model list:

```bash
kubectl exec -n ppu deepseek-v41-flash-agg-sglang-0 \
  -c sglang -- curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu deepseek-v41-flash-agg-sglang-0 \
  -c sglang -- curl -sS -i http://127.0.0.1:8999/v1/models
```

Send a real inference request:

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

Expected results:

```text
GET /health         -> HTTP/1.1 200 OK
GET /v1/models      -> HTTP/1.1 200 OK with model id "deepseek-v4.1-flash"
POST /v1/chat/...   -> HTTP/1.1 200 OK with generated text
```

### 4.2 PD Smoke Test

Check that Prefill, Decode, and Router are present and Ready:

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=deepseek-v41-flash-pd -o wide

kubectl get rbg deepseek-v41-flash-pd -n ppu
```

Check Prefill and Decode health:

```bash
kubectl exec -n ppu deepseek-v41-flash-pd-prefill-0 \
  -c sglang -- curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu deepseek-v41-flash-pd-decode-0 \
  -c sglang -- curl -sS -i http://127.0.0.1:8997/health
```

Check the Router through the RBG headless Service
`s-deepseek-v41-flash-pd-router`:

```bash
kubectl exec -n ppu deepseek-v41-flash-pd-prefill-0 \
  -c sglang -- curl -sS -i http://s-deepseek-v41-flash-pd-router:8000/readyz

kubectl exec -n ppu deepseek-v41-flash-pd-prefill-0 \
  -c sglang -- curl -sS -i http://s-deepseek-v41-flash-pd-router:8000/v1/models
```

Send a real inference request through the Router:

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

Expected results:

```text
Prefill /health      -> HTTP/1.1 200 OK
Decode /health       -> HTTP/1.1 200 OK
Router /readyz       -> HTTP/1.1 200 OK
Router /v1/models    -> HTTP/1.1 200 OK with model id "deepseek-v4.1-flash"
Router /v1/chat/...  -> HTTP/1.1 200 OK with generated text
```

Inspect the role logs to confirm that the request passes through both roles and
that the KV transfer succeeds:

```bash
kubectl logs -n ppu deepseek-v41-flash-pd-prefill-0 -c sglang --tail=100
kubectl logs -n ppu deepseek-v41-flash-pd-decode-0 -c sglang --tail=100
kubectl logs -n ppu deepseek-v41-flash-pd-router-0 -c router --tail=100
```

You can also forward the Router Pod and test from your workstation:

```bash
kubectl port-forward -n ppu pod/deepseek-v41-flash-pd-router-0 8000:8000

curl http://127.0.0.1:8000/v1/models
```

## Cleanup

Delete the RBG objects when the validation is complete:

```bash
kubectl delete -f agg.yaml --ignore-not-found
kubectl delete -f pd-1p1d.yaml --ignore-not-found
```

Delete the namespace and PVC only when the DeepSeek V4.1 Flash weights are no
longer needed.

## Operational Notes

- Changing the SGLang version, PPU runtime, model quantization, or startup
  parameters invalidates the smoke test results. Re-run the aggregated and PD
  smoke tests after any change.
- When you update startup parameters, delete and recreate the RBG instead of
  relying on an in-place update.
- The model PVC is intended for DeepSeek V4.1 Flash weights. If the runtime
  writes DeepGEMM or JIT caches, mount a separate writable volume and point the
  cache directories to it.
- With `hostNetwork: true`, the engine ports are node-level resources. Keep a
  port plan for PPU nodes, avoid overlapping ports with other workloads, and
  keep the `podAntiAffinity` rules when scaling a role to multiple replicas.
- sgl-router is versioned separately from SGLang. This manifest uses static
  `--worker-urls`; update the router arguments if you change the RBG name, role
  names, or replica count.
- For production traffic, size Prefill and Decode independently and validate the
  P/D ratio with real input lengths, output lengths, and concurrency.
