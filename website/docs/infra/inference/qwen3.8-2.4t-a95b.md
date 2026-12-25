---
sidebar_position: 9
title: Qwen3.8-2.4T-A95B
description: Deploy Qwen3.8-2.4T-A95B on PPU with RBG in aggregated and PD-disaggregated modes.
---

# Qwen3.8-2.4T-A95B

This guide deploys Qwen3.8-2.4T-A95B on PPU nodes with
[RoleBasedGroup (RBG)](./rbg.md) and SGLang.

| Topology | Roles | Entry point | PPU |
| --- | --- | --- | --- |
| Aggregated | `sglang` (LWP size 2) | SGLang HTTP port `30000` | 16 (2 nodes) |
| PD disaggregated (1P1D) | `prefill` (LWP 2), `decode` (LWP 2), `router` | sgl-router HTTP port `30002` | 32 (4 nodes) |

The examples use namespace `ppu`, PVC `model-pvc`, and model path
`/mnt/models/qwen3.8-2.4t-a95b`. Replace these values with your own environment
settings.

## 1. Prerequisites

- **Kubernetes cluster**: Kubernetes 1.24 or later with `kubectl` access.
- **RBG**: RBG installed with the `workloads.x-k8s.io/v1alpha2` API:

  ```bash
  kubectl get crd rolebasedgroups.workloads.x-k8s.io
  ```

- **PPU devices**: enough PPU resources are available on the nodes. The
  aggregated topology uses `leaderWorkerPattern` with 2 Pods × 8 PPUs (TP16),
  and PD 1P1D uses 2 Pods × 8 PPUs for Prefill plus 2 Pods × 8 PPUs for Decode.
  Add `nodeSelector` or `tolerations` if PPU nodes are labeled or tainted.
- **A model PVC**: a PersistentVolumeClaim named `model-pvc` that is writable
  during model download and readable by every serving Pod. Use ReadWriteMany or
  equivalent shared storage for multi-node or PD deployments. The capacity must
  hold the full model weights.
- **RDMA and host networking (PD disaggregation)**: RDMA devices are available
  on Prefill and Decode nodes and the cluster exposes the `rdma/hca` resource.
  RDMA workloads use `hostNetwork: true`; this guide uses fixed host ports:
  - Aggregated: HTTP `30000`, distributed `29500`
  - Prefill: HTTP `30000`, bootstrap `30001`, distributed `29500`, KV events
    `5557`
  - Decode: HTTP `30000`, distributed `29500`, KV events `5558`
  - Router: HTTP `30002`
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

- The model is about 1.27 TB (213 safetensors shards). For faster loading, copy
  it to node-local NVMe with `RoleBasedGroupWarmup` and point `--model-path` at
  the local path; this guide mounts the shared PVC directly.
- Use `--weight-loader-prefetch-num-threads=1` and mmap; the validated
  deployment avoids multithread loading and `fastsafetensors` on PPU.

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

Run and verify the Job:

```bash
kubectl apply -f model-pull-job.yaml
kubectl wait --for=condition=complete job/model-pull-qwen38 -n ppu --timeout=7200s
kubectl logs job/model-pull-qwen38 -n ppu
kubectl delete job model-pull-qwen38 -n ppu
```

If the weights are already stored in object storage or on a host filesystem,
sync them into `/mnt/models/qwen3.8-2.4t-a95b` on the PVC with your existing
mechanism instead of using this Job.

## 3. Deploy the Inference Service

Start with the aggregated topology to validate Qwen3.8-2.4T-A95B, the image, PPU
plugin, and PVC. Then deploy the PD-disaggregated topology when separate Prefill
and Decode scaling is needed.

### 3.1 Aggregated Deployment

In the aggregated topology, `leaderWorkerPattern` organizes a 2-node / 16-PPU
instance (TP16). The Prefill and Decode roles share one engine in this topology.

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

Save the manifest as `agg.yaml` and deploy:

```bash
kubectl apply --server-side -f agg.yaml
kubectl wait --for=condition=Ready \
  rbg/qwen38-24t-a95b-agg \
  -n ppu --timeout=7200s
```

### 3.2 PD-Disaggregated Deployment with SGLang Router

In the PD-disaggregated topology, Prefill and Decode are separate 2-node
`leaderWorkerPattern` roles. Prefill uses TP16 with `fa3`; Decode uses TP16 +
DP16 + EP16. sgl-router connects to the Prefill and Decode leader Pods through
RBG headless Service DNS with static `--worker-urls`.

Key configuration details:

- **Prefill bootstrap port**: set `--disaggregation-bootstrap-port=30001`
  explicitly; otherwise SGLang uses 8998 and the router handshake to 30001 fails
  with `Connection refused`.
- **Decode memory fraction**: use `--mem-fraction-static=0.9`; 0.8 or 0.85
  leaves no GPU memory for KV cache under DP/EP.
- **Loading threads**: use `--weight-loader-prefetch-num-threads=1` with mmap;
  do not enable multithread load or `fastsafetensors` on PPU.
- **Multi-node init**: `--dist-init-addr`, `--nnodes`, and `--node-rank` use
  `RBG_LWP_LEADER_ADDRESS`, `RBG_LWP_GROUP_SIZE`, and `RBG_LWP_WORKER_INDEX`.
- **Router uses leader Pod DNS names**: `--worker-urls` points at the Prefill
  leader Pod (`<rbg>-prefill-0-0`) and Decode leader Pod (`<rbg>-decode-0-0`)
  through RBG headless Services, so sgl-router does not route to worker Pods.
  Update the URL list if you change the RBG name, role names, or replica count.
- **KV events** are enabled with `--kv-events-config` for sgl-router
  `cache_aware`.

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

Save the manifest as `pd-1p1d.yaml` and deploy:

```bash
kubectl apply --server-side -f pd-1p1d.yaml
kubectl wait --for=condition=Ready \
  rbg/qwen38-24t-a95b-pd \
  -n ppu --timeout=7200s
```

The Router stays unready until both Prefill and Decode are Ready and registered.

## 4. Smoke Test

### 4.1 Aggregated Smoke Test

Check the RBG and Pod status:

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=qwen38-24t-a95b-agg -o wide

kubectl get rbg qwen38-24t-a95b-agg -n ppu
```

Check health and the model list:

```bash
kubectl exec -n ppu qwen38-24t-a95b-agg-sglang-0-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:30000/health

kubectl exec -n ppu qwen38-24t-a95b-agg-sglang-0-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:30000/v1/models
```

Send a real inference request:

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

Expected results:

```text
GET /health         -> HTTP/1.1 200 OK
GET /v1/models      -> HTTP/1.1 200 OK with model id "qwen3.8-2.4t-a95b"
POST /v1/chat/...   -> HTTP/1.1 200 OK with generated text
```

### 4.2 PD Smoke Test

Check that Prefill, Decode, and Router are present and Ready:

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=qwen38-24t-a95b-pd -o wide

kubectl get rbg qwen38-24t-a95b-pd -n ppu
```

Check Prefill and Decode health:

```bash
kubectl exec -n ppu qwen38-24t-a95b-pd-prefill-0-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:30000/health

kubectl exec -n ppu qwen38-24t-a95b-pd-decode-0-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:30000/health
```

Check the Router through the `s-qwen38-24t-a95b-pd-router` Service:

```bash
kubectl exec -n ppu qwen38-24t-a95b-pd-prefill-0-0 -c sglang -- \
  curl -sS -i http://s-qwen38-24t-a95b-pd-router:30002/readyz

kubectl exec -n ppu qwen38-24t-a95b-pd-prefill-0-0 -c sglang -- \
  curl -sS -i http://s-qwen38-24t-a95b-pd-router:30002/v1/models
```

Send a real inference request through the Router:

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

Expected results:

```text
Prefill /health      -> HTTP/1.1 200 OK
Decode /health       -> HTTP/1.1 200 OK
Router /readyz       -> HTTP/1.1 200 OK
Router /v1/models    -> HTTP/1.1 200 OK with model id "qwen3.8-2.4t-a95b"
Router /v1/chat/...  -> HTTP/1.1 200 OK with generated text
```

Inspect the role logs:

```bash
kubectl logs -n ppu qwen38-24t-a95b-pd-prefill-0-0 -c sglang --tail=100
kubectl logs -n ppu qwen38-24t-a95b-pd-decode-0-0 -c sglang --tail=100
kubectl logs -n ppu qwen38-24t-a95b-pd-router-0 -c router --tail=100
```

Port-forward the Router Pod for local testing:

```bash
kubectl port-forward -n ppu pod/qwen38-24t-a95b-pd-router-0 30002:30002
curl http://127.0.0.1:30002/v1/models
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
- The model is large; the first load can take a long time. Increase readiness
  timeouts and `--timeout` values as needed.
- The validated 2-node Decode configuration is a reduced PD setup for smoke
  testing; the official performance recipe uses a larger Decode deployment.
- The router is versioned separately from SGLang. This manifest uses static
  `--worker-urls`; update the router arguments if you change RBG/Role names or
  replica count.
