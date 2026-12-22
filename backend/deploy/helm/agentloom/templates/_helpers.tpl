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
{{- printf "%s-env" (include "agentloom.fullname" .) -}}
{{- end -}}

{{/* image ref for a kind (python|toolgate|ingress|web); digest wins over tag */}}
{{- define "agentloom.image" -}}
{{- $img := index .root.Values.image .kind -}}
{{- if $img.digest -}}
{{- printf "%s@%s" $img.repository $img.digest -}}
{{- else -}}
{{- printf "%s:%s" $img.repository (default .root.Chart.AppVersion $img.tag) -}}
{{- end -}}
{{- end -}}

{{/*
All workloads as one map: .Values.components plus one "worker-<lane>" entry per enabled worker lane,
built from the shared .Values.worker template. Use: (include "agentloom.components" . | fromYaml)
*/}}
{{- define "agentloom.components" -}}
{{- $out := dict -}}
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
