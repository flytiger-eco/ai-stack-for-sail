---
sidebar_position: 8
title: GLM 5.2
description: Deploy GLM 5.2 MXFP4-FP8 on PPU with RBG in aggregated and PD-disaggregated modes.
---

# GLM 5.2

This guide deploys GLM 5.2 MXFP4-FP8 on PPU nodes with
[RoleBasedGroup (RBG)](./rbg.md) and SGLang.

| Topology | Roles | Entry point | PPU |
| --- | --- | --- | --- |
| Aggregated | `sglang` | SGLang HTTP port `8999` | 8 |
| PD disaggregated (1P1D) | `prefill`, `decode`, `router` | sgl-router HTTP port `8000` | 24 |

The examples use namespace `ppu`, PVC `model-pvc`, and model path
`/mnt/models/glm-5.2-mxfp4-fp8`. Replace these values with your own environment
settings.

## 1. Prerequisites

- **Kubernetes cluster**: Kubernetes 1.24 or later with `kubectl` access.
- **RBG**: RBG installed with the `workloads.x-k8s.io/v1alpha2` API:

  ```bash
  kubectl get crd rolebasedgroups.workloads.x-k8s.io
  ```

- **PPU devices**: enough PPU resources are available on the nodes. The
  aggregated topology uses 8 PPUs in one Pod (TP8), and PD 1P1D uses 8 PPUs for
  Prefill plus 16 PPUs (2 nodes × 8 PPUs) for Decode. Add `nodeSelector` or
  `tolerations` if PPU nodes are labeled or tainted.
- **A model PVC**: a PersistentVolumeClaim named `model-pvc` that is writable
  during model download and readable by every serving Pod. Use ReadWriteMany or
  equivalent shared storage for multi-node or PD deployments. The capacity must
  hold the full model weights.
- **RDMA and host networking (PD disaggregation)**: RDMA devices are available
  on Prefill and Decode nodes and the cluster exposes the `rdma/hca` resource.
  RDMA workloads use `hostNetwork: true`; this guide uses fixed host ports:
  - Aggregated: HTTP `8999`
  - Prefill: HTTP `8999`, bootstrap `8998`, KV events `5557`
  - Decode: HTTP `8997`, distributed `20000`, KV events `5558`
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
  maas-registry-vpc.cn-wulanchabu.cr.aliyuncs.com/llminfer/ppu:v0.5.14_34dc212feb_ppu-dev-0.5.14_20260917_144834
  ```

  The SGLang image exposes `disaggregation_mode` and
  `disaggregation_bootstrap_port` through `/server_info`; sgl-router reads these
  fields to distinguish Prefill from Decode and to find the bootstrap port.

- The 1P1D topology needs 3 nodes with 8 PPUs each: 1 Prefill node and 2 Decode
  nodes. Prefill uses `leaderWorkerPattern` with `size: 1` and `replicas: 1`;
  Decode uses `leaderWorkerPattern` with `size: 2` (1 leader + 1 worker).
- The validated image is from the model delivery environment; mirror it to your
  own registry if needed. The Pods run with `securityContext.privileged: true`
  as in the validated manifest.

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

Run and verify the Job:

```bash
kubectl apply -f model-pull-job.yaml
kubectl wait --for=condition=complete job/model-pull-glm-52 -n ppu --timeout=7200s
kubectl logs job/model-pull-glm-52 -n ppu
kubectl delete job model-pull-glm-52 -n ppu
```

If the weights are already stored in object storage or on a host filesystem,
sync them into `/mnt/models/glm-5.2-mxfp4-fp8` on the PVC with your existing
mechanism instead of using this Job.

## 3. Deploy the Inference Service

Start with the aggregated topology to validate GLM 5.2 MXFP4-FP8, the image, PPU
plugin, and PVC. Then deploy the PD-disaggregated topology when separate Prefill
and Decode scaling is needed.

### 3.1 Aggregated Deployment

In the aggregated topology, a single `sglang` role runs TP8 with DSA attention,
EAGLE speculative decoding, and Prefill Context Parallel across 8 PPUs.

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

Save the manifest as `agg.yaml` and deploy:

```bash
kubectl apply --server-side -f agg.yaml
kubectl wait --for=condition=Ready \
  rbg/glm-52-agg \
  -n ppu --timeout=3600s
```

### 3.2 PD-Disaggregated Deployment with SGLang Router

In the PD-disaggregated topology, Prefill runs 1 instance of TP8 + CP8 (1 node)
and Decode runs one 2-node instance of TP16 + EP16 + DP16. sgl-router replaces
the GIE front door and connects to the Prefill and Decode leader Pods through
RBG headless Service DNS with static `--worker-urls`.

Key configuration details:

- **Prefill**: 1 instance, 1 node / 8 PPUs; TP8 + CP8 +
  `moe-a2a-backend deepep` with `deepep-mode normal`, HiCache enabled, 128 max
  running requests.
- **Decode**: 1 instance, `leaderWorkerPattern` size 2 (1 leader + 1 worker, 2
  nodes / 16 PPUs); TP16 + EP16 + DP16. `--dist-init-addr`, `--nnodes`, and
  `--node-rank` use RBG LWP environment variables.
- **Router uses leader Pod DNS names**: `--worker-urls` lists the Prefill
  leader Pod (`<rbg>-prefill-0-0`) and the Decode leader Pod
  (`<rbg>-decode-0-0`) through RBG headless Services. Update this list if you
  change the RBG name, role names, or replica count.
- **Host ports**: Prefill uses `8999`/`8998`/`5557`, Decode uses
  `8997`/`20000`/`5558`. Each engine Pod requests 8 PPUs, so Pods of different
  instances occupy distinct nodes.
- **KV events** are enabled with `--kv-events-config` for sgl-router
  `cache_aware`.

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

Save the manifest as `pd-1p1d.yaml` and deploy:

```bash
kubectl apply --server-side -f pd-1p1d.yaml
kubectl wait --for=condition=Ready \
  rbg/glm-52-pd \
  -n ppu --timeout=3600s
```

The Router stays unready until both Prefill and Decode are Ready and registered.

## 4. Smoke Test

### 4.1 Aggregated Smoke Test

Check the RBG and Pod status:

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=glm-52-agg -o wide

kubectl get rbg glm-52-agg -n ppu
```

Check health and the model list:

```bash
kubectl exec -n ppu glm-52-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu glm-52-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/v1/models
```

Send a real inference request:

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

Expected results:

```text
GET /health         -> HTTP/1.1 200 OK
GET /v1/models      -> HTTP/1.1 200 OK with model id "GLM-5.2-MXFP4-FP8"
POST /v1/chat/...   -> HTTP/1.1 200 OK with generated text
```

### 4.2 PD Smoke Test

Check that Prefill, Decode, and Router are present and Ready:

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=glm-52-pd -o wide

kubectl get rbg glm-52-pd -n ppu
```

Check Prefill and Decode health:

```bash
kubectl exec -n ppu glm-52-pd-prefill-0-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu glm-52-pd-decode-0-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8997/health
```

Check the Router through the `s-glm-52-pd-router` Service:

```bash
kubectl exec -n ppu glm-52-pd-prefill-0-0 -c sglang -- \
  curl -sS -i http://s-glm-52-pd-router:8000/readyz

kubectl exec -n ppu glm-52-pd-prefill-0-0 -c sglang -- \
  curl -sS -i http://s-glm-52-pd-router:8000/v1/models
```

Send a real inference request through the Router:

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

Expected results:

```text
Prefill /health      -> HTTP/1.1 200 OK
Decode /health       -> HTTP/1.1 200 OK
Router /readyz       -> HTTP/1.1 200 OK
Router /v1/models    -> HTTP/1.1 200 OK with model id "GLM-5.2-MXFP4-FP8"
Router /v1/chat/...  -> HTTP/1.1 200 OK with generated text
```

Inspect the role logs:

```bash
kubectl logs -n ppu glm-52-pd-prefill-0-0 -c sglang --tail=100
kubectl logs -n ppu glm-52-pd-decode-0-0 -c sglang --tail=100
kubectl logs -n ppu glm-52-pd-router-0 -c router --tail=100
```

Port-forward the Router Pod for local testing:

```bash
kubectl port-forward -n ppu pod/glm-52-pd-router-0 8000:8000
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
- The validated source manifest used node selectors such as `paic.nodetype`;
  replace them with your cluster's labels or use tolerations / node affinity.
- The source document validates a 4P1D layout with a GIE front door; this guide
  uses 1P1D with sgl-router and static ports. Verify routing and scheduling in
  your cluster before production.
- The router is versioned separately from SGLang. This manifest uses static
  `--worker-urls`; update the router arguments if you change RBG/Role names or
  replica count.
