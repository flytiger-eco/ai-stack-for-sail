---
sidebar_position: 10
title: Qwen4-35B-A3B
description: Deploy Qwen4-35B-A3B on PPU with RBG in aggregated and PD-disaggregated modes.
---

# Qwen4-35B-A3B

This guide deploys Qwen4-35B-A3B on PPU nodes with
[RoleBasedGroup (RBG)](./rbg.md) and SGLang.

| Topology | Roles | Entry point | PPU |
| --- | --- | --- | --- |
| Aggregated | `sglang` | SGLang HTTP port `8999` | 1 |
| PD disaggregated (1P1D) | `prefill`, `decode`, `router` | sgl-router HTTP port `8000` | 2 |

The examples use namespace `ppu`, PVC `model-pvc`, and model path
`/mnt/models/qwen4-35b-a3b`. Replace these values with your own environment
settings.

## 1. Prerequisites

- **Kubernetes cluster**: Kubernetes 1.24 or later with `kubectl` access.
- **RBG**: RBG installed with the `workloads.x-k8s.io/v1alpha2` API:

  ```bash
  kubectl get crd rolebasedgroups.workloads.x-k8s.io
  ```

- **PPU devices**: enough PPU resources are available on the nodes. The
  aggregated topology uses 1 PPU (TP1), and PD 1P1D uses 1 PPU for Prefill plus
  1 PPU for Decode. Add `nodeSelector` or `tolerations` if PPU nodes are labeled
  or tainted.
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
  egslingjun-registry.cn-wulanchabu.cr.aliyuncs.com/egslingjun-tmp/sglang:sail-qwen4-35b-a3b-ppu2.2.1
  ```

  The SGLang image exposes `disaggregation_mode` and
  `disaggregation_bootstrap_port` through `/server_info`; sgl-router reads these
  fields to distinguish Prefill from Decode and to find the bootstrap port.

- The source document validates the single-Pod deployment with port-allocator;
  this guide uses fixed host ports and `hostNetwork: true`.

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
  name: model-pull-qwen4-35b-a3b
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
            --model "Qwen/Qwen4-35B-A3B" \
            --local_dir /mnt/models/qwen4-35b-a3b \
            --max-workers 8
          ls -la /mnt/models/qwen4-35b-a3b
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
kubectl wait --for=condition=complete job/model-pull-qwen4-35b-a3b -n ppu --timeout=7200s
kubectl logs job/model-pull-qwen4-35b-a3b -n ppu
kubectl delete job model-pull-qwen4-35b-a3b -n ppu
```

If the weights are already stored in object storage or on a host filesystem,
sync them into `/mnt/models/qwen4-35b-a3b` on the PVC with your existing
mechanism instead of using this Job.

## 3. Deploy the Inference Service

Start with the aggregated topology to validate Qwen4-35B-A3B, the image, PPU
plugin, and PVC. Then deploy the PD-disaggregated topology when separate Prefill
and Decode scaling is needed.

### 3.1 Aggregated Deployment

In the aggregated topology, a single `sglang` role runs the model on 1 PPU
(TP1). The command enables `fa3` attention and NEXTN speculative decoding as
validated for this image.

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: qwen4-35b-a3b-agg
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
            model: qwen4-35b-a3b
            deployment-type: aggregated
        spec:
          hostNetwork: true
          dnsPolicy: ClusterFirstWithHostNet
          affinity:
            podAntiAffinity:
              requiredDuringSchedulingIgnoredDuringExecution:
              - labelSelector:
                  matchLabels:
                    rbg.workloads.x-k8s.io/group-name: qwen4-35b-a3b-agg
                    component: sglang
                topologyKey: kubernetes.io/hostname
          containers:
          - name: sglang
            image: egslingjun-registry.cn-wulanchabu.cr.aliyuncs.com/egslingjun-tmp/sglang:sail-qwen4-35b-a3b-ppu2.2.1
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
                --trust-remote-code \
                --model-path /mnt/models/qwen4-35b-a3b \
                --served-model-name "Qwen/Qwen4-35B-A3B" \
                --enable-metrics \
                --tp-size 1 \
                --attention-backend fa3 \
                --speculative-algorithm NEXTN \
                --speculative-num-steps 3 \
                --speculative-eagle-topk 1 \
                --speculative-num-draft-tokens 4 \
                --reasoning-parser auto
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: SGLANG_SAIL_PLA_CUDA
              value: '1'
            - name: DG_USE_MOE_DYNAMIC_TILE
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '256'
            - name: SGLANG_OPT_FLASHMLA_SPARSE_PREFILL
              value: '1'
            - name: SGLANG_SAIL_DEEPEP_RECV_HOOK
              value: '0'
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
                cpu: '40'
                memory: 500Gi
                t-head.cn/ppu: '1'
              limits:
                cpu: '40'
                memory: 500Gi
                t-head.cn/ppu: '1'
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
          - name: cache
            emptyDir: {}
          - name: rtccache
            emptyDir: {}
          - name: sglangcache
            emptyDir: {}
          - name: dshm
            emptyDir:
              medium: Memory
              sizeLimit: 64Gi

```

Save the manifest as `agg.yaml` and deploy:

```bash
kubectl apply --server-side -f agg.yaml
kubectl wait --for=condition=Ready \
  rbg/qwen4-35b-a3b-agg \
  -n ppu --timeout=3600s
```

### 3.2 PD-Disaggregated Deployment with SGLang Router

The source document does not include a PD layout for this model. This guide
extends the validated single-engine command into a 1P1D topology with one
Prefill PPU, one Decode PPU, Mooncake KV transfer, and sgl-router using static
worker URLs through RBG headless Service DNS. Verify the PD behavior on your
hardware before production.

Key configuration details:

- **PD is an extension**: the source model guide validates the aggregated
  deployment only. The PD layout here follows the same engine command plus
  standard SGLang PD flags; test it in your environment.
- **1 PPU per role**: Prefill and Decode each request 1 PPU and `rdma/hca: 1`.
- **KV events** are enabled with `--kv-events-config` for sgl-router
  `cache_aware`.
- **Router discovery** uses static `--worker-urls` pointing at RBG headless
  Service DNS names; no extra worker Services or ServiceAccount/RBAC are needed.

```yaml
apiVersion: workloads.x-k8s.io/v1alpha2
kind: RoleBasedGroup
metadata:
  name: qwen4-35b-a3b-pd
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
            model: qwen4-35b-a3b
            deployment-type: pd-1p1d
        spec:
          hostNetwork: true
          dnsPolicy: ClusterFirstWithHostNet
          affinity:
            podAntiAffinity:
              requiredDuringSchedulingIgnoredDuringExecution:
              - labelSelector:
                  matchLabels:
                    rbg.workloads.x-k8s.io/group-name: qwen4-35b-a3b-pd
                    component: prefill
                topologyKey: kubernetes.io/hostname
          containers:
          - name: sglang
            image: egslingjun-registry.cn-wulanchabu.cr.aliyuncs.com/egslingjun-tmp/sglang:sail-qwen4-35b-a3b-ppu2.2.1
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
                --trust-remote-code \
                --model-path /mnt/models/qwen4-35b-a3b \
                --served-model-name "Qwen/Qwen4-35B-A3B" \
                --enable-metrics \
                --tp-size 1 \
                --attention-backend fa3 \
                --speculative-algorithm NEXTN \
                --speculative-num-steps 3 \
                --speculative-eagle-topk 1 \
                --speculative-num-draft-tokens 4 \
                --reasoning-parser auto \
                --disable-radix-cache \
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
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: SGLANG_SAIL_PLA_CUDA
              value: '1'
            - name: DG_USE_MOE_DYNAMIC_TILE
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '256'
            - name: SGLANG_OPT_FLASHMLA_SPARSE_PREFILL
              value: '1'
            - name: SGLANG_SAIL_DEEPEP_RECV_HOOK
              value: '0'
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
                cpu: '40'
                memory: 500Gi
                t-head.cn/ppu: '1'
                rdma/hca: '1'
              limits:
                cpu: '40'
                memory: 500Gi
                t-head.cn/ppu: '1'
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
          - name: cache
            emptyDir: {}
          - name: rtccache
            emptyDir: {}
          - name: sglangcache
            emptyDir: {}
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
            model: qwen4-35b-a3b
            deployment-type: pd-1p1d
        spec:
          hostNetwork: true
          dnsPolicy: ClusterFirstWithHostNet
          affinity:
            podAntiAffinity:
              requiredDuringSchedulingIgnoredDuringExecution:
              - labelSelector:
                  matchLabels:
                    rbg.workloads.x-k8s.io/group-name: qwen4-35b-a3b-pd
                    component: decode
                topologyKey: kubernetes.io/hostname
          containers:
          - name: sglang
            image: egslingjun-registry.cn-wulanchabu.cr.aliyuncs.com/egslingjun-tmp/sglang:sail-qwen4-35b-a3b-ppu2.2.1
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
                --trust-remote-code \
                --model-path /mnt/models/qwen4-35b-a3b \
                --served-model-name "Qwen/Qwen4-35B-A3B" \
                --enable-metrics \
                --tp-size 1 \
                --attention-backend fa3 \
                --speculative-algorithm NEXTN \
                --speculative-num-steps 3 \
                --speculative-eagle-topk 1 \
                --speculative-num-draft-tokens 4 \
                --reasoning-parser auto \
                --disable-radix-cache \
                --disaggregation-mode decode \
                --disaggregation-transfer-backend mooncake \
                --disaggregation-ib-device mlx5_bond_0,mlx5_bond_1,mlx5_bond_2,mlx5_bond_3 \
                --kv-events-config='{"publisher":"zmq","endpoint":"tcp://*:5558","topic":"kv"}'
            env:
            - name: POD_IP
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: SGLANG_JIT_DEEPGEMM_PRECOMPILE
              value: '0'
            - name: SGLANG_SAIL_PLA_CUDA
              value: '1'
            - name: DG_USE_MOE_DYNAMIC_TILE
              value: '1'
            - name: SGLANG_DEEPEP_NUM_MAX_DISPATCH_TOKENS_PER_RANK
              value: '256'
            - name: SGLANG_OPT_FLASHMLA_SPARSE_PREFILL
              value: '1'
            - name: SGLANG_SAIL_DEEPEP_RECV_HOOK
              value: '0'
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
                cpu: '40'
                memory: 500Gi
                t-head.cn/ppu: '1'
                rdma/hca: '1'
              limits:
                cpu: '40'
                memory: 500Gi
                t-head.cn/ppu: '1'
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
          - name: cache
            emptyDir: {}
          - name: rtccache
            emptyDir: {}
          - name: sglangcache
            emptyDir: {}
          - name: dshm
            emptyDir:
              medium: Memory
              sizeLimit: 64Gi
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
            model: qwen4-35b-a3b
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
            - Qwen/Qwen4-35B-A3B
            - --tokenizer-path
            - /mnt/models/qwen4-35b-a3b/tokenizer.json
            - --policy
            - cache_aware
            - --worker-urls
            - http://qwen4-35b-a3b-pd-prefill-0.s-qwen4-35b-a3b-pd-prefill:8999
            - http://qwen4-35b-a3b-pd-decode-0.s-qwen4-35b-a3b-pd-decode:8997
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
  rbg/qwen4-35b-a3b-pd \
  -n ppu --timeout=3600s
```

The Router stays unready until both Prefill and Decode are Ready and registered.

## 4. Smoke Test

### 4.1 Aggregated Smoke Test

Check the RBG and Pod status:

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=qwen4-35b-a3b-agg -o wide

kubectl get rbg qwen4-35b-a3b-agg -n ppu
```

Check health and the model list:

```bash
kubectl exec -n ppu qwen4-35b-a3b-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu qwen4-35b-a3b-agg-sglang-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/v1/models
```

Send a real inference request:

```bash
kubectl exec -n ppu qwen4-35b-a3b-agg-sglang-0 -c sglang -- \
  curl -sS http://127.0.0.1:8999/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "Qwen/Qwen4-35B-A3B",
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
GET /v1/models      -> HTTP/1.1 200 OK with model id "Qwen/Qwen4-35B-A3B"
POST /v1/chat/...   -> HTTP/1.1 200 OK with generated text
```

### 4.2 PD Smoke Test

Check that Prefill, Decode, and Router are present and Ready:

```bash
kubectl get pods -n ppu \
  -l rbg.workloads.x-k8s.io/group-name=qwen4-35b-a3b-pd -o wide

kubectl get rbg qwen4-35b-a3b-pd -n ppu
```

Check Prefill and Decode health:

```bash
kubectl exec -n ppu qwen4-35b-a3b-pd-prefill-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8999/health

kubectl exec -n ppu qwen4-35b-a3b-pd-decode-0 -c sglang -- \
  curl -sS -i http://127.0.0.1:8997/health
```

Check the Router through the `s-qwen4-35b-a3b-pd-router` Service:

```bash
kubectl exec -n ppu qwen4-35b-a3b-pd-prefill-0 -c sglang -- \
  curl -sS -i http://s-qwen4-35b-a3b-pd-router:8000/readyz

kubectl exec -n ppu qwen4-35b-a3b-pd-prefill-0 -c sglang -- \
  curl -sS -i http://s-qwen4-35b-a3b-pd-router:8000/v1/models
```

Send a real inference request through the Router:

```bash
kubectl exec -n ppu qwen4-35b-a3b-pd-prefill-0 -c sglang -- \
  curl -sS http://s-qwen4-35b-a3b-pd-router:8000/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "Qwen/Qwen4-35B-A3B",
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
Router /v1/models    -> HTTP/1.1 200 OK with model id "Qwen/Qwen4-35B-A3B"
Router /v1/chat/...  -> HTTP/1.1 200 OK with generated text
```

Inspect the role logs:

```bash
kubectl logs -n ppu qwen4-35b-a3b-pd-prefill-0 -c sglang --tail=100
kubectl logs -n ppu qwen4-35b-a3b-pd-decode-0 -c sglang --tail=100
kubectl logs -n ppu qwen4-35b-a3b-pd-router-0 -c router --tail=100
```

Port-forward the Router Pod for local testing:

```bash
kubectl port-forward -n ppu pod/qwen4-35b-a3b-pd-router-0 8000:8000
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
- Qwen4 is a reasoning model: with small `max_tokens`, output may stay in the
  reasoning stage and return empty `content`.
- The router is versioned separately from SGLang. This manifest uses static
  `--worker-urls`; update the router arguments if you change RBG/Role names or
  replica count.
