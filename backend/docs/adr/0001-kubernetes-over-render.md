# ADR 0001: Kubernetes (EKS) instead of Render

- Status: accepted (2026-12-22, owner request)
- Context: the first design used Render (simple PaaS). The owner asked for Kubernetes and the full DevOps toolchain. We now run four services (3 Python, 1 Rust), need queue-driven autoscaling for workers, network isolation for a tool gateway that makes outbound calls, and canary releases.
- Decision: AWS EKS in ap-south-1 (Mumbai, closest to the owner and first users), Terraform for infra, Helm chart for the app, Argo CD (GitOps) for delivery, KEDA for worker scaling, External Secrets for secrets, Argo Rollouts for api canaries.
- Consequences: + per-service scaling (KEDA on stream lag), NetworkPolicies, canaries, portable to other clouds. - more to operate (cluster upgrades, add-ons) and higher base cost (~control plane + 3 nodes + NAT). Mitigation: managed node groups, Spot for workers, one NAT in staging.
