# Cluster add-ons for managed / plain Kubernetes (EKS, GKE, AKS, any cluster without deploy/platform)

Install order (exact commands in docs/deploy/eks.md, gke.md, aks.md):
1. Gateway API CRDs + Envoy Gateway (`oci://docker.io/envoyproxy/gateway-helm`, same version as deploy/platform)
2. cert-manager with Gateway API support
3. `edge/` (this chart): GatewayClass `envoy`, Gateway `public` (HTTP 80 + HTTPS 443) in envoy-gateway-system,
   a Let's Encrypt ClusterIssuer, one Certificate for app./api./mcp./auth.<domain>, HTTP->HTTPS redirect,
   and the HTTPRoute for Keycloak (auth.<domain>).
4. Optional: KEDA, kube-prometheus-stack (the AgentLoom chart then adds ScaledObjects / ServiceMonitors itself).

The AgentLoom chart attaches its HTTPRoutes to Gateway `public`, listener `https` (gateway.parentRef).
