{{- define "agentloom.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agentloom.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "agentloom.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agentloom.labels" -}}
helm.sh/chart: {{ include "agentloom.chart" . }}
app.kubernetes.io/name: {{ include "agentloom.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: agentloom
{{- end -}}

{{- define "agentloom.selectorLabels" -}}
app.kubernetes.io/name: {{ include "agentloom.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{/* Component helpers: call with (dict "root" $ "name" "api") */}}
{{- define "agentloom.componentName" -}}
{{- printf "%s-%s" (include "agentloom.fullname" .root) .name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agentloom.componentLabels" -}}
{{ include "agentloom.labels" .root }}
app.kubernetes.io/component: {{ .name }}
{{- end -}}

{{- define "agentloom.componentSelector" -}}
{{ include "agentloom.selectorLabels" .root }}
app.kubernetes.io/component: {{ .name }}
{{- end -}}

{{- define "agentloom.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- include "agentloom.fullname" . -}}
{{- else -}}
default
{{- end -}}
{{- end -}}

{{- define "agentloom.envSecretName" -}}
{{- if and (not .Values.externalSecrets.enabled) (not .Values.secrets.create) .Values.secrets.existingSecret -}}
{{- .Values.secrets.existingSecret -}}
{{- else -}}
{{- printf "%s-env" (include "agentloom.fullname" .) -}}
{{- end -}}
{{- end -}}

{{/* image ref for a kind (python|toolgate|ingress|web): <registry>/<repository>; digest wins over tag */}}
{{- define "agentloom.image" -}}
{{- $img := index .root.Values.image .kind -}}
{{- $reg := default .root.Values.global.imageRegistry $img.registry | trimSuffix "/" -}}
{{- $repo := ternary (printf "%s/%s" $reg $img.repository) $img.repository (ne $reg "") -}}
{{- if $img.digest -}}
{{- printf "%s@%s" $repo $img.digest -}}
{{- else -}}
{{- printf "%s:%s" $repo (default .root.Chart.AppVersion $img.tag) -}}
{{- end -}}
{{- end -}}

{{/* "true" when the cluster serves an API group/version (or it was passed with --api-versions) */}}
{{- define "agentloom.has" -}}
{{- if .root.Capabilities.APIVersions.Has .api -}}true{{- end -}}
{{- end -}}

{{- define "agentloom.kedaOn" -}}
{{- if and .Values.keda.enabled (include "agentloom.has" (dict "root" . "api" "keda.sh/v1alpha1")) -}}true{{- end -}}
{{- end -}}

{{- define "agentloom.rolloutsOn" -}}
{{- if and .Values.rollouts.enabled (include "agentloom.has" (dict "root" . "api" "argoproj.io/v1alpha1/Rollout")) -}}true{{- end -}}
{{- end -}}

{{- define "agentloom.gatewayOn" -}}
{{- if and .Values.gateway.enabled (include "agentloom.has" (dict "root" . "api" "gateway.networking.k8s.io/v1/HTTPRoute")) -}}true{{- end -}}
{{- end -}}

{{- define "agentloom.esoOn" -}}
{{- if and .Values.externalSecrets.enabled (include "agentloom.has" (dict "root" . "api" (printf "%s/ExternalSecret" .Values.externalSecrets.apiVersion))) -}}true{{- end -}}
{{- end -}}

{{- define "agentloom.promOperatorOn" -}}
{{- if include "agentloom.has" (dict "root" . "api" "monitoring.coreos.com/v1") -}}true{{- end -}}
{{- end -}}

{{/* Migration Job as a Helm hook? migrations.hook "" = auto (no hook for bundled Postgres) */}}
{{- define "agentloom.migrationHook" -}}
{{- $h := .Values.migrations.hook -}}
{{- if kindIs "bool" $h -}}{{- if $h -}}true{{- end -}}
{{- else if ne .Values.postgres.mode "bundled" -}}true{{- end -}}
{{- end -}}

{{/* ---------- hosts and URLs (derived from global.domain unless set) ---------- */}}
{{- define "agentloom.scheme" -}}{{ ternary "https" "http" (eq (toString .Values.global.tls) "true") }}{{- end -}}

{{/* (dict "root" $ "name" "app|api|mcp") */}}
{{- define "agentloom.host" -}}
{{- $h := index .root.Values.hosts .name -}}
{{- if $h -}}{{ $h }}{{- else -}}{{ printf "%s.%s" .name .root.Values.global.domain }}{{- end -}}
{{- end -}}

{{- define "agentloom.appUrl" -}}{{ include "agentloom.scheme" . }}://{{ include "agentloom.host" (dict "root" . "name" "app") }}{{- end -}}

{{- define "agentloom.oidcIssuer" -}}
{{- default (printf "%s://auth.%s/realms/agentloom" (include "agentloom.scheme" .) .Values.global.domain) .Values.config.oidcIssuer -}}
{{- end -}}

{{- define "agentloom.oidcJwksUrl" -}}
{{- default (printf "%s/protocol/openid-connect/certs" (include "agentloom.oidcIssuer" .)) .Values.config.oidcJwksUrl -}}
{{- end -}}

{{- define "agentloom.corsOrigins" -}}{{ default (include "agentloom.appUrl" .) .Values.config.corsOrigins }}{{- end -}}

{{- define "agentloom.webApiUrl" -}}
{{- default (printf "%s://%s" (include "agentloom.scheme" .) (include "agentloom.host" (dict "root" . "name" "api"))) .Values.config.web.apiUrl -}}
{{- end -}}

{{- define "agentloom.webIngressUrl" -}}{{ default (include "agentloom.webApiUrl" .) .Values.config.web.ingressUrl }}{{- end -}}

{{- define "agentloom.webMcpUrl" -}}
{{- default (printf "%s://%s/mcp" (include "agentloom.scheme" .) (include "agentloom.host" (dict "root" . "name" "mcp"))) .Values.config.web.mcpUrl -}}
{{- end -}}

{{/* ---------- bundled data stores ---------- */}}
{{- define "agentloom.pgHost" -}}{{ include "agentloom.fullname" . }}-postgres{{- end -}}
{{- define "agentloom.valkeyHost" -}}{{ include "agentloom.fullname" . }}-valkey{{- end -}}

{{/*
All workloads as one map: .Values.components plus one "worker-<lane>" entry per enabled worker lane,
built from the shared .Values.worker template. Use: (include "agentloom.components" . | fromYaml)
*/}}
{{- define "agentloom.components" -}}
{{- $out := dict -}}
{{- $kedaOn := include "agentloom.kedaOn" . -}}
{{- range $name, $c := .Values.components -}}
{{- if $c.enabled -}}
{{- $_ := set $out $name $c -}}
{{- end -}}
{{- end -}}
{{- $w := .Values.worker -}}
{{- range $lane, $l := $w.lanes -}}
{{- if $l.enabled -}}
{{- $keda := dict "enabled" true "minReplicas" $l.minReplicas "maxReplicas" $l.maxReplicas "pollingInterval" $w.keda.pollingInterval "cooldownPeriod" $w.keda.cooldownPeriod "cpu" $w.keda.cpu "stream" (dict "name" $l.stream "consumerGroup" $w.consumerGroup "lagCount" $l.lagCount "enableTLS" $w.keda.enableTLS "addressSecretKey" $w.keda.addressSecretKey "passwordSecretKey" $w.keda.passwordSecretKey) -}}
{{- $c := dict "enabled" true "lane" $lane "imageKind" $w.imageKind "command" $w.command "port" $w.port "metricsPath" $w.metricsPath "replicas" $l.minReplicas "resources" $l.resources "probes" $w.probes "terminationGracePeriodSeconds" $l.terminationGracePeriodSeconds "preStopSleepSeconds" $w.preStopSleepSeconds "hpa" (dict "enabled" false) "keda" $keda "pdb" $l.pdb "service" (dict "enabled" true) "env" (dict "AL_WORKER_LANE" $lane "AL_RUNS_STREAM" $l.stream) -}}
{{- $_ := set $out (printf "worker-%s" $lane) $c -}}
{{- end -}}
{{- end -}}
{{- /* No KEDA in the cluster (or keda.enabled=false): CPU HPA with the same bounds (min >= 1). */ -}}
{{- if not $kedaOn -}}
{{- range $name, $c := $out -}}
{{- if and $c.keda $c.keda.enabled -}}
{{- $min := max 1 (int $c.keda.minReplicas) -}}
{{- $c2 := deepCopy $c -}}
{{- $_ := set $c2 "hpa" (dict "enabled" true "minReplicas" $min "maxReplicas" (max $min (int $c.keda.maxReplicas)) "cpu" (int (default "70" $c.keda.cpu))) -}}
{{- $_ := set $c2 "keda" (dict "enabled" false) -}}
{{- $_ := set $c2 "replicas" $min -}}
{{- $_ := set $out $name $c2 -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- toYaml $out -}}
{{- end -}}

{{/* ConfigMap suffix for an image kind */}}
{{- define "agentloom.configName" -}}
{{- printf "%s-%s" (include "agentloom.fullname" .root) .kind -}}
{{- end -}}

{{/* Pod template shared by Deployment and Rollout. Args: root, name, c (component values) */}}
{{- define "agentloom.podTemplate" -}}
{{- $root := .root -}}
{{- $c := .c -}}
{{- $img := index $root.Values.image $c.imageKind -}}
metadata:
  labels:
    {{- include "agentloom.componentSelector" . | nindent 4 }}
    {{- if $c.lane }}
    agentloom.io/lane: {{ $c.lane }}
    {{- end }}
    {{- with $root.Values.global.podLabels }}
    {{- toYaml . | nindent 4 }}
    {{- end }}
  annotations:
    checksum/config: {{ include (print $root.Template.BasePath "/configmap.yaml") $root | sha256sum }}
    {{- with $root.Values.global.podAnnotations }}
    {{- toYaml . | nindent 4 }}
    {{- end }}
spec:
  serviceAccountName: {{ include "agentloom.serviceAccountName" $root }}
  automountServiceAccountToken: {{ $root.Values.serviceAccount.automountToken }}
  {{- with $root.Values.global.imagePullSecrets }}
  imagePullSecrets:
    {{- toYaml . | nindent 4 }}
  {{- end }}
  terminationGracePeriodSeconds: {{ $c.terminationGracePeriodSeconds | default 30 }}
  securityContext:
    {{- $psc := deepCopy $root.Values.podSecurityContext }}
    {{- if $c.runAsUser }}
    {{- $_ := set $psc "runAsUser" $c.runAsUser }}
    {{- $_ := set $psc "runAsGroup" $c.runAsUser }}
    {{- $_ := set $psc "fsGroup" $c.runAsUser }}
    {{- end }}
    {{- toYaml $psc | nindent 4 }}
  {{- if $root.Values.topologySpread.enabled }}
  topologySpreadConstraints:
    - maxSkew: {{ $root.Values.topologySpread.maxSkewZone }}
      topologyKey: topology.kubernetes.io/zone
      whenUnsatisfiable: ScheduleAnyway
      labelSelector:
        matchLabels:
          {{- include "agentloom.componentSelector" . | nindent 10 }}
    - maxSkew: {{ $root.Values.topologySpread.maxSkewHost }}
      topologyKey: kubernetes.io/hostname
      whenUnsatisfiable: ScheduleAnyway
      labelSelector:
        matchLabels:
          {{- include "agentloom.componentSelector" . | nindent 10 }}
  {{- end }}
  containers:
    - name: {{ .name }}
      image: {{ include "agentloom.image" (dict "root" $root "kind" $c.imageKind) | quote }}
      imagePullPolicy: {{ $img.pullPolicy }}
      {{- with $c.command }}
      command:
        {{- toYaml . | nindent 8 }}
      {{- end }}
      ports:
        - name: http
          containerPort: {{ $c.port }}
          protocol: TCP
      envFrom:
        - configMapRef:
            name: {{ include "agentloom.configName" (dict "root" $root "kind" $c.imageKind) }}
      env:
        {{- if eq $c.imageKind "toolgate" }}
        - name: TG_SERVICE_TOKEN
          valueFrom:
            secretKeyRef: { name: {{ include "agentloom.envSecretName" $root }}, key: AL_TOOLGATE_TOKEN }
        {{- end }}
        {{- range $envName := (index $root.Values.externalSecrets.envFor $c.imageKind) }}
        - name: {{ $envName }}
          valueFrom:
            secretKeyRef: { name: {{ include "agentloom.envSecretName" $root }}, key: {{ $envName }}, optional: {{ not (has $envName (list "ING_SERVICE_TOKEN" "AL_DATABASE_URL" "AL_REDIS_URL" "AL_TOOLGATE_TOKEN")) }} }
        {{- end }}
        {{- range $k, $v := $c.env }}
        - name: {{ $k }}
          value: {{ $v | quote }}
        {{- end }}
        {{- if eq $c.imageKind "python" }}
        - name: AL_SERVICE_NAME
          value: "agentloom-{{ .name }}"
        {{- end }}
        - name: POD_NAME
          valueFrom: { fieldRef: { fieldPath: metadata.name } }
        - name: OTEL_SERVICE_NAME
          value: "agentloom-{{ .name }}"
        - name: OTEL_RESOURCE_ATTRIBUTES
          value: "service.name=agentloom-{{ .name }},deployment.environment={{ $root.Values.global.env }}"
      {{- with $c.probes }}
      {{- with .startup }}
      startupProbe:
        httpGet: { path: {{ .path }}, port: http }
        periodSeconds: {{ .periodSeconds }}
        failureThreshold: {{ .failureThreshold }}
      {{- end }}
      {{- with .liveness }}
      livenessProbe:
        httpGet: { path: {{ .path }}, port: http }
        periodSeconds: {{ .periodSeconds }}
        failureThreshold: {{ .failureThreshold }}
        timeoutSeconds: 3
      {{- end }}
      {{- with .readiness }}
      readinessProbe:
        httpGet: { path: {{ .path }}, port: http }
        periodSeconds: {{ .periodSeconds }}
        failureThreshold: {{ .failureThreshold }}
        timeoutSeconds: 3
      {{- end }}
      {{- end }}
      {{- if gt (int ($c.preStopSleepSeconds | default 0)) 0 }}
      lifecycle:
        preStop:
          sleep: { seconds: {{ $c.preStopSleepSeconds }} }
      {{- end }}
      resources:
        {{- toYaml $c.resources | nindent 8 }}
      securityContext:
        {{- toYaml $root.Values.containerSecurityContext | nindent 8 }}
      volumeMounts:
        - { name: tmp, mountPath: /tmp }
        {{- range $c.extraEmptyDirs }}
        - { name: {{ .name }}, mountPath: {{ .mountPath }} }
        {{- end }}
  volumes:
    - name: tmp
      emptyDir: { sizeLimit: 256Mi }
    {{- range $c.extraEmptyDirs }}
    - name: {{ .name }}
      emptyDir: { sizeLimit: 64Mi }
    {{- end }}
{{- end -}}

{{/* Gateway API parentRefs block. Arg: .Values.gateway */}}
{{- define "agentloom.parentRef" -}}
parentRefs:
  - name: {{ .parentRef.name }}
    namespace: {{ .parentRef.namespace }}
    sectionName: {{ .parentRef.sectionName }}
{{- end -}}

{{/* Response security headers for public routes (one-line flow map) */}}
{{- define "agentloom.securityHeaders" -}}
{ type: ResponseHeaderModifier, responseHeaderModifier: { set: [{ name: Strict-Transport-Security, value: "max-age=31536000; includeSubDomains" }, { name: X-Content-Type-Options, value: nosniff }, { name: Referrer-Policy, value: strict-origin-when-cross-origin }] } }
{{- end -}}

{{/* ---------- install-time checks (rendered by validate.yaml) ---------- */}}
{{- define "agentloom.isWeakSecret" -}}
{{- $v := lower (toString .) -}}
{{- if or (lt (len $v) 24) (contains "change-me" $v) (contains "changeme" $v) (contains "placeholder" $v) (contains "example" $v) -}}true{{- end -}}
{{- end -}}

{{- define "agentloom.validate" -}}
{{- $v := .Values -}}
{{- $insecure := $v.global.allowInsecureDefaults -}}
{{- $d := toString $v.global.domain -}}
{{- if and (not $d) (not (and $v.hosts.app $v.hosts.api $v.hosts.mcp)) -}}
{{- fail "global.domain is required (your base domain, e.g. agentloom.mycompany.com; hosts default to app./api./mcp.<domain>)" -}}
{{- end -}}
{{- if and (not $insecure) (regexMatch "(^|\\.)example\\.(com|org|net|internal)$" $d) -}}
{{- fail (printf "global.domain %q is a placeholder. Set your real domain (or global.allowInsecureDefaults=true for a throwaway dev install)." $d) -}}
{{- end -}}
{{- if and (has $v.global.env (list "staging" "prod")) (ne $v.config.authMode "oidc") -}}
{{- fail "config.authMode must be oidc when global.env is staging or prod (the API refuses dev auth there)" -}}
{{- end -}}
{{- if and (has $v.global.env (list "staging" "prod")) $insecure -}}
{{- fail "global.allowInsecureDefaults=true is only for local/dev installs, not staging/prod" -}}
{{- end -}}
{{- if and $v.gateway.enabled $v.ingress.enabled -}}
{{- fail "enable either gateway (Gateway API) or ingress (classic Ingress), not both" -}}
{{- end -}}
{{- if not (has $v.postgres.mode (list "cnpg" "bundled" "external")) -}}{{- fail "postgres.mode must be cnpg, bundled or external" -}}{{- end -}}
{{- if not (has $v.valkey.mode (list "platform" "bundled" "external")) -}}{{- fail "valkey.mode must be platform, bundled or external" -}}{{- end -}}
{{- if and $v.externalSecrets.enabled $v.secrets.create -}}
{{- fail "use externalSecrets.enabled OR secrets.create, not both" -}}
{{- end -}}
{{- if and (not $v.externalSecrets.enabled) (not $v.secrets.create) (or (eq $v.postgres.mode "bundled") (eq $v.valkey.mode "bundled")) -}}
{{- fail "bundled postgres/valkey need secrets.create=true (the chart builds the connection URLs)" -}}
{{- end -}}
{{- if $v.secrets.create -}}
{{- $s := $v.secrets -}}
{{- $req := dict "secrets.toolgateToken" $s.toolgateToken "secrets.internalToken" $s.internalToken "secrets.appDbPassword" $s.appDbPassword -}}
{{- if eq $v.config.authMode "dev" -}}{{- $_ := set $req "secrets.jwtSecret" $s.jwtSecret -}}{{- end -}}
{{- if eq $v.postgres.mode "bundled" -}}{{- $_ := set $req "secrets.postgresPassword" $s.postgresPassword -}}{{- end -}}
{{- if eq $v.valkey.mode "bundled" -}}{{- $_ := set $req "secrets.valkeyPassword" $s.valkeyPassword -}}{{- end -}}
{{- if ne $v.postgres.mode "bundled" -}}
{{- $_ := set $req "secrets.databaseUrl" $s.databaseUrl -}}
{{- $_ := set $req "secrets.databaseMigrationUrl" $s.databaseMigrationUrl -}}
{{- end -}}
{{- if ne $v.valkey.mode "bundled" -}}{{- $_ := set $req "secrets.redisUrl" $s.redisUrl -}}{{- end -}}
{{- range $k, $val := $req -}}
{{- if not $val -}}
{{- fail (printf "%s is required with secrets.create=true (generate one: openssl rand -hex 32, or run scripts/gen-secrets.sh)" $k) -}}
{{- end -}}
{{- $weak := ternary (regexMatch "(?i)change-?me" (toString $val)) (eq (include "agentloom.isWeakSecret" $val) "true") (hasSuffix "Url" $k) -}}
{{- if and (not $insecure) $weak -}}
{{- fail (printf "%s looks like a placeholder or is shorter than 24 characters. Generate a strong value (openssl rand -hex 32). Dev only: global.allowInsecureDefaults=true." $k) -}}
{{- end -}}
{{- end -}}
{{- if and (ne $v.postgres.mode "bundled") $s.databaseUrl (not (contains $s.appDbPassword $s.databaseUrl)) -}}
{{- fail "secrets.databaseUrl must use the agentloom_app role with secrets.appDbPassword (the migration sets that password)" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/* Key/values of the chart-built env Secret (secrets.create=true) */}}
{{- define "agentloom.secretData" -}}
{{- $s := .Values.secrets -}}
{{- $db := .Values.postgres.bundled.database -}}
{{- $out := dict "AL_TOOLGATE_TOKEN" $s.toolgateToken "AL_INTERNAL_TOKEN" $s.internalToken "ING_SERVICE_TOKEN" $s.internalToken "AL_APP_DB_PASSWORD" $s.appDbPassword "AL_JWT_SECRET" $s.jwtSecret "AL_LLM_API_KEY" $s.llmApiKey "AL_OPENAI_API_KEY" $s.openaiApiKey "AL_ANTHROPIC_API_KEY" $s.anthropicApiKey "AL_SENTRY_DSN" $s.sentryDsn "AL_LANGFUSE_PUBLIC_KEY" $s.langfusePublicKey "AL_LANGFUSE_SECRET_KEY" $s.langfuseSecretKey -}}
{{- if eq .Values.postgres.mode "bundled" -}}
{{- $h := include "agentloom.pgHost" . -}}
{{- $_ := set $out "AL_DATABASE_URL" (printf "postgresql+asyncpg://agentloom_app:%s@%s:5432/%s" (urlquery $s.appDbPassword) $h $db) -}}
{{- $_ := set $out "AL_DATABASE_MIGRATION_URL" (printf "postgresql+asyncpg://%s:%s@%s:5432/%s" .Values.postgres.bundled.ownerUser (urlquery $s.postgresPassword) $h $db) -}}
{{- $_ := set $out "POSTGRES_PASSWORD" $s.postgresPassword -}}
{{- else -}}
{{- $_ := set $out "AL_DATABASE_URL" $s.databaseUrl -}}
{{- $_ := set $out "AL_DATABASE_MIGRATION_URL" $s.databaseMigrationUrl -}}
{{- end -}}
{{- if eq .Values.valkey.mode "bundled" -}}
{{- $h := include "agentloom.valkeyHost" . -}}
{{- $_ := set $out "AL_REDIS_URL" (printf "redis://:%s@%s:6379/0" (urlquery $s.valkeyPassword) $h) -}}
{{- $_ := set $out "KEDA_REDIS_ADDRESS" (printf "%s:6379" $h) -}}
{{- else -}}
{{- $_ := set $out "AL_REDIS_URL" $s.redisUrl -}}
{{- $_ := set $out "KEDA_REDIS_ADDRESS" .Values.valkey.external.address -}}
{{- end -}}
{{- $_ := set $out "ING_REDIS_URL" (get $out "AL_REDIS_URL") -}}
{{- $_ := set $out "KEDA_REDIS_PASSWORD" $s.valkeyPassword -}}
{{- $_ := set $out "VALKEY_PASSWORD" $s.valkeyPassword -}}
{{- toYaml $out -}}
{{- end -}}

{{/* NetworkPolicy egress rules to Postgres / Valkey for the configured mode */}}
{{- define "agentloom.npPostgres" -}}
{{- $d := .Values.deps -}}
{{- if eq .Values.postgres.mode "cnpg" -}}
- to:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: {{ $d.postgres.namespace }} } }
      podSelector: { matchLabels: { cnpg.io/cluster: {{ $d.postgres.clusterName }} } }
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: {{ $d.postgres.namespace }} } }
      podSelector: { matchLabels: { cnpg.io/poolerName: {{ $d.postgres.poolerName }} } }
  ports: [{ port: 5432, protocol: TCP }]
{{- else if eq .Values.postgres.mode "bundled" -}}
- to:
    - podSelector:
        matchLabels:
          {{- include "agentloom.selectorLabels" . | nindent 10 }}
          app.kubernetes.io/component: postgres
  ports: [{ port: 5432, protocol: TCP }]
{{- else -}}
- to:
    {{- range .Values.postgres.external.cidrs }}
    - ipBlock: { cidr: {{ . }} }
    {{- end }}
  ports: [{ port: {{ .Values.postgres.external.port }}, protocol: TCP }]
{{- end -}}
{{- end -}}

{{- define "agentloom.npValkey" -}}
{{- $d := .Values.deps -}}
{{- if eq .Values.valkey.mode "platform" -}}
- to:
    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: {{ $d.valkey.namespace }} } }
      podSelector:
        matchExpressions:
          - { key: app.kubernetes.io/name, operator: In, values: [{{ join ", " $d.valkey.podNames }}] }
  ports: [{ port: {{ $d.valkey.port }}, protocol: TCP }]
{{- else if eq .Values.valkey.mode "bundled" -}}
- to:
    - podSelector:
        matchLabels:
          {{- include "agentloom.selectorLabels" . | nindent 10 }}
          app.kubernetes.io/component: valkey
  ports: [{ port: 6379, protocol: TCP }]
{{- else -}}
- to:
    {{- range .Values.valkey.external.cidrs }}
    - ipBlock: { cidr: {{ . }} }
    {{- end }}
  ports: [{ port: {{ .Values.valkey.external.port }}, protocol: TCP }]
{{- end -}}
{{- end -}}
