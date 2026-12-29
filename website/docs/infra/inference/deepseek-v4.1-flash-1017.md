---
sidebar_position: 6
title: DeepSeek V4.1 Flash 1017
description: Deploy DeepSeek V4.1 Flash 1017 on PPU with RBG in aggregated and PD-disaggregated modes.
---

# DeepSeek V4.1 Flash 1017

This guide deploys DeepSeek V4.1 Flash 1017 on PPU nodes with
[RoleBasedGroup (RBG)](./rbg.md) and SGLang.

| Topology | Roles | Entry point | PPU |
| --- | --- | --- | --- |
| Aggregated | `sglang` | SGLang HTTP port `8999` | 8 |
| PD disaggregated (1P1D) | `prefill`, `decode`, `router` | sgl-router HTTP port `8000` | 16 |

The examples use namespace `ppu`, PVC `model-pvc`, and model path
`/mnt/models/deepseek-v4.1-flash-1017`. Replace these values with your own
environment settings.

## 1. Prerequisites

- **Kubernetes cluster**: Kubernetes 1.24 or later with `kubectl` access.
- **RBG**: RBG installed with the `workloads.x-k8s.io/v1alpha2` API:

  ```bash
  kubectl get crd rolebasedgroups.workloads.x-k8s.io
  ```

- **PPU devices**: enough PPU resources are available on the nodes. The
  aggregated topology uses 8 PPUs in one Pod (TP8), and PD 1P1D uses 8 PPUs for
  Prefill plus 8 PPUs for Decode. Add `nodeSelector` or `tolerations` if PPU
  nodes are labeled or tainted.
- **A model PVC**: a PersistentVolumeClaim named `model-pvc` that is writable
  during model download and readable by every serving Pod. Use ReadWriteMany or
  equivalent shared storage for multi-node or PD deployments. The capacity must
  hold the full model weights.
- **RDMA and host networking (PD disaggregation)**: RDMA devices are available
  on Prefill and Decode nodes and the cluster exposes the `rdma/hca` resource.
  RDMA workloads use `hostNetwork: true`; this guide uses fixed host ports:
  - Aggregated: HTTP `8999`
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
  pkg.flytiger-eco.com/docker_tmp/llm:pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.18-py312-dpsk-v41-20260930
  ```

  The SGLang image exposes `disaggregation_mode` and
  `disaggregation_bootstrap_port` through `/server_info`; sgl-router reads these
  fields to distinguish Prefill from Decode and to find the bootstrap port.

- The 1017 checkpoint uses the SGLang 0.5.18 image and enables Prefill Context
  Parallel (`--enable-prefill-cp --cp-strategy interleave`) on the Prefill side
  only.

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
  name: model-pull-deepseek-v41-flash-1017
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
            --model "deepseek-ai/DeepSeek-V4.1-Flash-1017" \
            --local_dir /mnt/models/deepseek-v4.1-flash-1017 \
            --max-workers 8
          ls -la /mnt/models/deepseek-v4.1-flash-1017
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
kubectl wait --for=condition=complete job/model-pull-deepseek-v41-flash-1017 -n ppu --timeout=7200s
kubectl logs job/model-pull-deepseek-v41-flash-1017 -n ppu
kubectl delete job model-pull-deepseek-v41-flash-1017 -n ppu
```

If the weights are already stored in object storage or on a host filesystem,
sync them into `/mnt/models/deepseek-v4.1-flash-1017` on the PVC with your
existing mechanism instead of using this Job.

## 3. Deploy the Inference Service

Start with the aggregated topology to validate DeepSeek V4.1 Flash 1017, the
image, PPU plugin, and PVC. Then deploy the PD-disaggregated topology when
separate Prefill and Decode scaling is needed.

### 3.1 Aggregated Deployment

In the aggregated topology, a single `sglang` role runs Prefill and Decode with
TP8 across 8 PPUs. The command enables Prefill Context Parallel and DeepEP as
validated for the 1017 checkpoint.

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: deepseek-v41-flash-1017-agg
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
            model: deepseek-v4.1-flash-1017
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
                    rbg.workloads.x-k8s.io/group-name: deepseek-v41-flash-1017-agg
                    component: sglang
                topologyKey: kubernetes.io/hostname
          containers:
          - name: sglang
            image: pkg.flytiger-eco.com/docker_tmp/llm:pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.18-py312-dpsk-v41-20260930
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
                --model-path /mnt/models/deepseek-v4.1-flash-1017 \
                --disable-radix-cache \
                --trust-remote-code \
                --weight-loader-prefetch-checkpoints \
                --served-model-name deepseek-v4.1-flash-1017 \
                --max-running-requests 16 \
                --watchdog-timeout 3600 \
                --dist-timeout 3600 \
                --enable-metrics \
                --grammar-backend none \
                --reasoning-parser auto \
                --tool-call-parser auto \
                --enable-prefill-cp \
                --cp-strategy interleave \
                --tp-size 8 \
                --moe-a2a-backend deepep \
                --deepep-mode auto \
                --disable-overlap-schedule \
                --disable-shared-experts-fusion \
                --disable-custom-all-reduce \
                --chunked-prefill-size 19968 \
                --mem-fraction-static 0.80
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: GLOO_SOCKET_IFNAME
              value: eth0
            - name: NCCL_SOCKET_IFNAME
              value: eth0
            - name: TP_SOCKET_IFNAME
              value: eth0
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
            - name: NCCL_IB_DISABLE
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '256'
            - name: SGLANG_OPT_FLASHMLA_SPARSE_PREFILL
              value: '1'
            - name: SGLANG_SAIL_DEEPEP_RECV_HOOK
              value: '0'
            - name: SGLANG_WARMUP_TIMEOUT
              value: '3600'
            - name: SGLANG_HEALTH_CHECK_TIMEOUT
              value: '120'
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
                cpu: '240'
                memory: 1200Gi
                t-head.cn/ppu: '8'
              limits:
                cpu: '240'
                memory: 1200Gi
                t-head.cn/ppu: '8'
            readinessProbe:
              httpGet:
                path: /health
                port: 8999
              periodSeconds: 10
              timeoutSeconds: 10
              failureThreshold: 90
            startupProbe:
              httpGet:
                path: /health
                port: 8999
              periodSeconds: 10
              timeoutSeconds: 10
              failureThreshold: 360
            volumeMounts:
            - name: models
              mountPath: /mnt/models
            - name: cache
              mountPath: /cache
            - name: rtccache
              mountPath: /usr/local/PPU_SDK/rtccache
            - name: sglangcache
              mountPath: /root/.cache/sglang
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
          - name: rtccache
            emptyDir: {}
          - name: sglangcache
            emptyDir: {}

```

Save the manifest as `agg.yaml` and deploy:

```bash
kubectl apply --server-side -f agg.yaml
kubectl wait --for=condition=Ready \
  rbg/deepseek-v41-flash-1017-agg \
  -n ppu --timeout=3600s
```

### 3.2 PD-Disaggregated Deployment with SGLang Router

In the PD-disaggregated topology, Prefill and Decode run as separate roles with
TP8 and Mooncake KV transfer. Prefill keeps Prefill Context Parallel; Decode
must not enable Context Parallel. sgl-router connects to the Prefill and Decode
Pods through RBG headless Service DNS with static `--worker-urls`.

Key configuration details:

- **Decode must not enable Context Parallel**: do not pass `--enable-prefill-cp`
  or `--cp-strategy` on Decode; otherwise Decode fails with
  `AssertionError: Decode cp size (8) should be equal to 1`.
- **Mooncake transport**: the validated PD YAML uses `MOONCAKE_PROTOCOL=nvlink`
  and `SGLANG_MOONCAKE_CUSTOM_MEM_POOL=NVLINK`; no IB device list is passed.
- **RDMA resources**: both Prefill and Decode request 8 PPUs, `rdma/hca: 1`, 240
  CPU, and 1200Gi memory.
- **KV events** are enabled with `--kv-events-config` for sgl-router
  `cache_aware`.
- **Router discovery** uses static `--worker-urls` pointing at RBG headless
  Service DNS names; no extra worker Services or ServiceAccount/RBAC are needed.

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: deepseek-v41-flash-1017-pd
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
            model: deepseek-v4.1-flash-1017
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
                    rbg.workloads.x-k8s.io/group-name: deepseek-v41-flash-1017-pd
                    component: prefill
                topologyKey: kubernetes.io/hostname
          containers:
          - name: sglang
            image: pkg.flytiger-eco.com/docker_tmp/llm:pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.18-py312-dpsk-v41-20260930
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
                --model-path /mnt/models/deepseek-v4.1-flash-1017 \
                --disable-radix-cache \
                --trust-remote-code \
                --weight-loader-prefetch-checkpoints \
                --served-model-name deepseek-v4.1-flash-1017 \
                --max-running-requests 16 \
                --watchdog-timeout 3600 \
                --dist-timeout 3600 \
                --enable-metrics \
                --grammar-backend none \
                --reasoning-parser auto \
                --tool-call-parser auto \
                --enable-prefill-cp \
                --cp-strategy interleave \
                --tp-size 8 \
                --moe-a2a-backend deepep \
                --deepep-mode auto \
                --disable-overlap-schedule \
                --disable-shared-experts-fusion \
                --disable-custom-all-reduce \
                --chunked-prefill-size 19968 \
                --mem-fraction-static 0.80 \
                --disaggregation-mode prefill \
                --disaggregation-transfer-backend mooncake \
                --disaggregation-bootstrap-port 8998 \
                --kv-events-config='{"publisher":"zmq","endpoint":"tcp://*:5557","topic":"kv"}'
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: GLOO_SOCKET_IFNAME
              value: eth0
            - name: NCCL_SOCKET_IFNAME
              value: eth0
            - name: TP_SOCKET_IFNAME
              value: eth0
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
            - name: NCCL_IB_DISABLE
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '256'
            - name: SGLANG_OPT_FLASHMLA_SPARSE_PREFILL
              value: '1'
            - name: SGLANG_SAIL_DEEPEP_RECV_HOOK
              value: '0'
            - name: SGLANG_WARMUP_TIMEOUT
              value: '3600'
            - name: SGLANG_HEALTH_CHECK_TIMEOUT
              value: '120'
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
            - name: MC_FORCE_MNNVL
              value: '1'
            - name: MOONCAKE_PROTOCOL
              value: nvlink
            - name: SGLANG_MOONCAKE_CUSTOM_MEM_POOL
              value: NVLINK
            - name: SGLANG_DISAGGREGATION_ALL_CP_RANKS_TRANSFER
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
                cpu: '240'
                memory: 1200Gi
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
                port: 8999
              periodSeconds: 10
              timeoutSeconds: 10
              failureThreshold: 90
            startupProbe:
              httpGet:
                path: /health
                port: 8999
              periodSeconds: 10
              timeoutSeconds: 10
              failureThreshold: 360
            volumeMounts:
            - name: models
              mountPath: /mnt/models
            - name: cache
              mountPath: /cache
            - name: rtccache
              mountPath: /usr/local/PPU_SDK/rtccache
            - name: sglangcache
              mountPath: /root/.cache/sglang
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
          - name: rtccache
            emptyDir: {}
          - name: sglangcache
            emptyDir: {}
  - name: decode
    replicas: 1
    standalonePattern:
      template:
        metadata:
          labels:
            app: sglang-inference
            component: decode
            model: deepseek-v4.1-flash-1017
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
                    rbg.workloads.x-k8s.io/group-name: deepseek-v41-flash-1017-pd
                    component: decode
                topologyKey: kubernetes.io/hostname
          containers:
          - name: sglang
            image: pkg.flytiger-eco.com/docker_tmp/llm:pytorch2.11.0-ubuntu24.04-cuda13.0-sglang0.5.18-py312-dpsk-v41-20260930
            imagePullPolicy: IfNotPresent
            command:
            - sh
            - -c
            - |-
              set -e
              mkdir -p /cache/deepgemm
              exec python3 -m sglang.launch_server \
                --host 0.0.0.0 \
                --port 8997 \
                --model-path /mnt/models/deepseek-v4.1-flash-1017 \
                --disable-radix-cache \
                --trust-remote-code \
                --weight-loader-prefetch-checkpoints \
                --served-model-name deepseek-v4.1-flash-1017 \
                --max-running-requests 16 \
                --watchdog-timeout 3600 \
                --dist-timeout 3600 \
                --enable-metrics \
                --grammar-backend none \
                --reasoning-parser auto \
                --tool-call-parser auto \
                --tp-size 8 \
                --moe-a2a-backend deepep \
                --deepep-mode auto \
                --disable-overlap-schedule \
                --disable-shared-experts-fusion \
                --disable-custom-all-reduce \
                --chunked-prefill-size 19968 \
                --mem-fraction-static 0.80 \
                --disaggregation-mode decode \
                --disaggregation-transfer-backend mooncake \
                --kv-events-config='{"publisher":"zmq","endpoint":"tcp://*:5558","topic":"kv"}'
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: GLOO_SOCKET_IFNAME
              value: eth0
            - name: NCCL_SOCKET_IFNAME
              value: eth0
            - name: TP_SOCKET_IFNAME
              value: eth0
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
            - name: NCCL_IB_DISABLE
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '256'
            - name: SGLANG_OPT_FLASHMLA_SPARSE_PREFILL
              value: '1'
            - name: SGLANG_SAIL_DEEPEP_RECV_HOOK
              value: '0'
            - name: SGLANG_WARMUP_TIMEOUT
              value: '3600'
            - name: SGLANG_HEALTH_CHECK_TIMEOUT
              value: '120'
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
            - name: MC_FORCE_MNNVL
              value: '1'
            - name: MOONCAKE_PROTOCOL
              value: nvlink
            - name: SGLANG_MOONCAKE_CUSTOM_MEM_POOL
              value: NVLINK
            - name: SGLANG_DISAGGREGATION_ALL_CP_RANKS_TRANSFER
              value: '1'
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
                cpu: '240'
                memory: 1200Gi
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
                port: 8997
              periodSeconds: 10
              timeoutSeconds: 10
              failureThreshold: 90
            startupProbe:
              httpGet:
                path: /health
                port: 8997
              periodSeconds: 10
              timeoutSeconds: 10
              failureThreshold: 360
            volumeMounts:
            - name: models
              mountPath: /mnt/models
            - name: cache
              mountPath: /cache
            - name: rtccache
              mountPath: /usr/local/PPU_SDK/rtccache
            - name: sglangcache
              mountPath: /root/.cache/sglang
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
          - name: rtccache
            emptyDir: {}
          - name: sglangcache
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
            model: deepseek-v4.1-flash-1017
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
            - deepseek-v4.1-flash-1017
            - --tokenizer-path
            - /mnt/models/deepseek-v4.1-flash-1017/tokenizer.json
            - --policy
            - cache_aware
            - --worker-urls
            - http://deepseek-v41-flash-1017-pd-prefill-0.s-deepseek-v41-flash-1017-pd-prefill:8999
            - http://deepseek-v41-flash-1017-pd-decode-0.s-deepseek-v41-flash-1017-pd-decode:8997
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
  rbg/deepseek-v41-flash-1017-pd \
  -n ppu --timeout=3600s
```

The Router stays unready until both Prefill and Decode are Ready and registered.

## 4. Smoke Test

### 4.1 Aggregated Smoke Test

Check the RBG and Pod status:

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=deepseek-v41-flash-1017-agg -o wide

kubectl get rbg deepseek-v41-flash-1017-agg -n ppu
```

Check health and the model list:

```bash
kubectl exec -n ppu deepseek-v41-flash-1017-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu deepseek-v41-flash-1017-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/v1/models
```

Send a real inference request:

```bash
kubectl exec -n ppu deepseek-v41-flash-1017-agg-sglang-0 -c sglang -- \
  curl -sS http://127.0.0.1:8999/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "deepseek-v4.1-flash-1017",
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
GET /v1/models      -> HTTP/1.1 200 OK with model id "deepseek-v4.1-flash-1017"
POST /v1/chat/...   -> HTTP/1.1 200 OK with generated text
```

### 4.2 PD Smoke Test

Check that Prefill, Decode, and Router are present and Ready:

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=deepseek-v41-flash-1017-pd -o wide

kubectl get rbg deepseek-v41-flash-1017-pd -n ppu
```

Check Prefill and Decode health:

```bash
kubectl exec -n ppu deepseek-v41-flash-1017-pd-prefill-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu deepseek-v41-flash-1017-pd-decode-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8997/health
```

Check the Router through the `s-deepseek-v41-flash-1017-pd-router` Service:

```bash
kubectl exec -n ppu deepseek-v41-flash-1017-pd-prefill-0 -c sglang -- \
  curl -sS -i http://s-deepseek-v41-flash-1017-pd-router:8000/readyz

kubectl exec -n ppu deepseek-v41-flash-1017-pd-prefill-0 -c sglang -- \
  curl -sS -i http://s-deepseek-v41-flash-1017-pd-router:8000/v1/models
```

Send a real inference request through the Router:

```bash
kubectl exec -n ppu deepseek-v41-flash-1017-pd-prefill-0 -c sglang -- \
  curl -sS http://s-deepseek-v41-flash-1017-pd-router:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "deepseek-v4.1-flash-1017",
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
Router /v1/models    -> HTTP/1.1 200 OK with model id "deepseek-v4.1-flash-1017"
Router /v1/chat/...  -> HTTP/1.1 200 OK with generated text
```

Inspect the role logs:

```bash
kubectl logs -n ppu deepseek-v41-flash-1017-pd-prefill-0 -c sglang --tail=100
kubectl logs -n ppu deepseek-v41-flash-1017-pd-decode-0 -c sglang --tail=100
kubectl logs -n ppu deepseek-v41-flash-1017-pd-router-0 -c router --tail=100
```

Port-forward the Router Pod for local testing:

```bash
kubectl port-forward -n ppu pod/deepseek-v41-flash-1017-pd-router-0 8000:8000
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
- The 1017 checkpoint path and startup flags differ from the base DeepSeek V4.1
  Flash guide; keep the checkpoint directory and image version together.
- The router is versioned separately from SGLang. This manifest uses static
  `--worker-urls`; update the router arguments if you change RBG/Role names or
  replica count.
