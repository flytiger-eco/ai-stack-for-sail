---
sidebar_position: 3
title: DeepSeek V4 Flash
description: Deploy DeepSeek V4 Flash 0731 on PPU with RBG in aggregated and PD-disaggregated modes.
---

# DeepSeek V4 Flash

This guide deploys DeepSeek V4 Flash (0731) on PPU nodes with
[RoleBasedGroup (RBG)](./rbg.md) and SGLang.

| Topology | Roles | Entry point | PPU |
| --- | --- | --- | --- |
| Aggregated | `sglang` | SGLang HTTP port `30002` | 4 |
| PD disaggregated (1P1D) | `prefill`, `decode`, `router` | sgl-router HTTP port `8000` | 8 |

The examples use namespace `ppu`, PVC `model-pvc`, and model path
`/mnt/models/deepseek-v4-flash/main`. Replace these values with your own
environment settings.

## 1. Prerequisites

- **Kubernetes cluster**: Kubernetes 1.24 or later with `kubectl` access.
- **RBG**: RBG installed with the `workloads.x-k8s.io/v1alpha2` API:

  ```bash
  kubectl get crd rolebasedgroups.workloads.x-k8s.io
  ```

- **PPU devices**: enough PPU resources are available on the nodes. The
  aggregated topology uses 4 PPUs in one Pod (TP4/EP4), and PD 1P1D uses 4 PPUs
  for Prefill plus 4 PPUs for Decode. Add `nodeSelector` or `tolerations` if PPU
  nodes are labeled or tainted.
- **A model PVC**: a PersistentVolumeClaim named `model-pvc` that is writable
  during model download and readable by every serving Pod. Use ReadWriteMany or
  equivalent shared storage for multi-node or PD deployments. The capacity must
  hold the full model weights.
- **RDMA and host networking (PD disaggregation)**: RDMA devices are available
  on Prefill and Decode nodes and the cluster exposes the `rdma/hca` resource.
  RDMA workloads use `hostNetwork: true`; this guide uses fixed host ports:
  - Aggregated: HTTP `30002`
  - Prefill: HTTP `8999`, bootstrap `8998`, KV events `5557`
  - Decode: HTTP `8997`, KV events `5558`
  - Router: HTTP `8000`
  Ensure the ports are free on the target nodes and avoid overlapping with other
  workloads. Same-role Pods use `podAntiAffinity` on single-Pod roles so
  replicas do not bind the same host port on one node. For multi-node LWP roles,
  each Pod requests 8 PPUs and therefore occupies a distinct node.
- **Container images**: the serving Pods can pull the image below (or a mirror
  of it), and the router can pull `lmsysorg/sgl-router:v0.1.0`. If an image is
  in a private registry, create an image pull secret and add `imagePullSecrets`
  to the Pod templates.

  ```text
  pkg.flytiger-eco.com/docker_release/llm:sdk2.2.0-pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.17-py312-20261001
  ```

  The SGLang image exposes `disaggregation_mode` and
  `disaggregation_bootstrap_port` through `/server_info`; sgl-router reads these
  fields to distinguish Prefill from Decode and to find the bootstrap port.

- The DeepSeek V4 Flash 0731 image is based on SGLang 0.5.17 and installs
  `apache-tvm-ffi` and `z3-solver` at startup; the Pod needs permission to
  install these packages or the image must include them.

Create a dedicated namespace:

```bash
kubectl create namespace ppu
```

## 2. Download the model to the PVC

Confirm that the PVC exists and is bound:

```bash
kubectl get pvc model-pvc -n ppu
```

The following Job downloads the model directly into the PVC with ModelScope.
Replace the model ID/revision with the value from the delivery manifest if it
differs.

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

Run and verify the Job:

```bash
kubectl apply -f model-pull-job.yaml
kubectl wait --for=condition=complete job/model-pull-deepseek-v4-flash -n ppu --timeout=7200s
kubectl logs job/model-pull-deepseek-v4-flash -n ppu
kubectl delete job model-pull-deepseek-v4-flash -n ppu
```

If the weights are already stored in object storage or on a host filesystem,
sync them into `/mnt/models/deepseek-v4-flash/main` on the PVC with your
existing mechanism instead of using this Job.

## 3. Deploy the Inference Service

Start with the aggregated topology to validate DeepSeek V4 Flash (0731), the
image, PPU plugin, and PVC. Then deploy the PD-disaggregated topology when
separate Prefill and Decode scaling is needed.

### 3.1 Aggregated Deployment

In the aggregated topology, a single `sglang` role runs Prefill and Decode in
one process with TP4/EP4 across 4 PPUs. The Pod uses `hostNetwork: true` and
listens on fixed port `30002`.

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

Save the manifest as `agg.yaml` and deploy:

```bash
kubectl apply --server-side -f agg.yaml
kubectl wait --for=condition=Ready \
  rbg/deepseek-v4-flash-agg \
  -n ppu --timeout=3600s
```

### 3.2 PD-Disaggregated Deployment with SGLang Router

In the PD-disaggregated topology, Prefill and Decode run as separate roles with
TP4/EP4 and Mooncake RDMA KV transfer. sgl-router connects to the Prefill and
Decode Pods through RBG headless Service DNS with static `--worker-urls`. Keep
the Context Parallel flags (`--enable-nsa-prefill-context-parallel`) out of the
PD Decode command; Decode requires `attn_cp_size == 1`.

Key configuration details:

- **Prefill and Decode** use `hostNetwork: true`, fixed ports, and
  `podAntiAffinity` for same-role replicas.
- **Do not enable Context Parallel on Decode**: the aggregated command includes
  `--enable-nsa-prefill-context-parallel` and
  `--nsa-prefill-cp-mode round-robin-split`, while both PD engine commands omit
  them. Enabling them on Decode causes
  `AssertionError: Decode cp size (4) should be equal to 1` and a restart loop.
- **RDMA resources**: both Prefill and Decode request `rdma/hca: 1`; without it
  Mooncake reports `No RDMA devices found`.
- **KV events** are enabled with `--kv-events-config` for sgl-router
  `cache_aware`.
- **Router discovery** uses static `--worker-urls` pointing at the RBG headless
  Service DNS names; no extra worker Services or ServiceAccount/RBAC are needed.
  The router reads the Prefill bootstrap port from `/server_info`.
- **Router startup order** uses `dependencies: ["prefill", "decode"]`.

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

Save the manifest as `pd-1p1d.yaml` and deploy:

```bash
kubectl apply --server-side -f pd-1p1d.yaml
kubectl wait --for=condition=Ready \
  rbg/deepseek-v4-flash-pd \
  -n ppu --timeout=3600s
```

The Router stays unready until both Prefill and Decode are Ready and registered.

## 4. Smoke Test

### 4.1 Aggregated Smoke Test

Check the RBG and Pod status:

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=deepseek-v4-flash-agg -o wide

kubectl get rbg deepseek-v4-flash-agg -n ppu
```

Check health and the model list:

```bash
kubectl exec -n ppu deepseek-v4-flash-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:30002/health

kubectl exec -n ppu deepseek-v4-flash-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:30002/v1/models
```

Send a real inference request:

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

Expected results:

```text
GET /health         -> HTTP/1.1 200 OK
GET /v1/models      -> HTTP/1.1 200 OK with model id "deepseek-v4-flash-0731"
POST /v1/chat/...   -> HTTP/1.1 200 OK with generated text
```

### 4.2 PD Smoke Test

Check that Prefill, Decode, and Router are present and Ready:

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=deepseek-v4-flash-pd -o wide

kubectl get rbg deepseek-v4-flash-pd -n ppu
```

Check Prefill and Decode health:

```bash
kubectl exec -n ppu deepseek-v4-flash-pd-prefill-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu deepseek-v4-flash-pd-decode-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8997/health
```

Check the Router through the `s-deepseek-v4-flash-pd-router` Service:

```bash
kubectl exec -n ppu deepseek-v4-flash-pd-prefill-0 -c sglang -- \
  curl -sS -i http://s-deepseek-v4-flash-pd-router:8000/readyz

kubectl exec -n ppu deepseek-v4-flash-pd-prefill-0 -c sglang -- \
  curl -sS -i http://s-deepseek-v4-flash-pd-router:8000/v1/models
```

Send a real inference request through the Router:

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

Expected results:

```text
Prefill /health      -> HTTP/1.1 200 OK
Decode /health       -> HTTP/1.1 200 OK
Router /readyz       -> HTTP/1.1 200 OK
Router /v1/models    -> HTTP/1.1 200 OK with model id "deepseek-v4-flash-0731"
Router /v1/chat/...  -> HTTP/1.1 200 OK with generated text
```

Inspect the role logs:

```bash
kubectl logs -n ppu deepseek-v4-flash-pd-prefill-0 -c sglang --tail=100
kubectl logs -n ppu deepseek-v4-flash-pd-decode-0 -c sglang --tail=100
kubectl logs -n ppu deepseek-v4-flash-pd-router-0 -c router --tail=100
```

Port-forward the Router Pod for local testing:

```bash
kubectl port-forward -n ppu pod/deepseek-v4-flash-pd-router-0 8000:8000
curl http://127.0.0.1:8000/v1/models
```

## Cleanup

Delete the RBG objects when validation is complete:

```bash
kubectl delete -f agg.yaml --ignore-not-found
kubectl delete -f pd-1p1d.yaml --ignore-not-found
```

Delete the namespace and PVC only when the model weights are no longer needed.

## Operational Notes

- Changing the SGLang version, PPU runtime, model quantization, or startup
  parameters invalidates the smoke test results. Re-run the smoke tests after
  any change.
- When startup parameters change, delete and recreate the RBG instead of relying
  on an in-place update.
- The model PVC stores weights; this guide mounts a separate ephemeral `cache`
  volume for DeepGEMM/JIT caches. Use hostPath or a persistent volume if cache
  reuse across restarts matters.
- PD uses Mooncake RDMA (`--disaggregation-transfer-backend mooncake`). If RDMA
  is unavailable in your environment, follow the same troubleshooting path as
  the model delivery manifest before changing the backend.
- The router is versioned separately from SGLang. This manifest uses static
  `--worker-urls`; update the router arguments if you change RBG/Role names or
  replica count.
