# Hetzner Cloud servers for a 3-server HA k3s cluster (embedded etcd) plus agents.
# Only creates machines, a private network and a firewall. k3s itself is installed by Ansible.
locals {
  labels = merge({ cluster = var.name, managed-by = "opentofu" }, var.labels)
}

resource "hcloud_ssh_key" "admin" {
  name       = "${var.name}-admin"
  public_key = var.ssh_public_key
  labels     = local.labels
}

resource "hcloud_network" "this" {
  name     = var.name
  ip_range = var.network_cidr
  labels   = local.labels
}

resource "hcloud_network_subnet" "nodes" {
  network_id   = hcloud_network.this.id
  type         = "cloud"
  network_zone = "eu-central"
  ip_range     = cidrsubnet(var.network_cidr, 8, 1)
}

# Spread servers over different physical hosts.
resource "hcloud_placement_group" "servers" {
  name   = "${var.name}-servers"
  type   = "spread"
  labels = local.labels
}

resource "hcloud_firewall" "nodes" {
  name   = "${var.name}-nodes"
  labels = local.labels

  rule {
    description = "SSH from admins"
    direction   = "in"
    protocol    = "tcp"
    port        = "22"
    source_ips  = var.admin_cidrs
  }
  rule {
    description = "k3s API from admins"
    direction   = "in"
    protocol    = "tcp"
    port        = "6443"
    source_ips  = var.admin_cidrs
  }
  rule {
    description = "HTTP (ACME HTTP-01 and redirect to HTTPS)"
    direction   = "in"
    protocol    = "tcp"
    port        = "80"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  rule {
    description = "HTTPS (Envoy Gateway)"
    direction   = "in"
    protocol    = "tcp"
    port        = "443"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  # Node-to-node traffic (etcd 2379-2380, kubelet 10250, flannel/wireguard) uses the private network,
  # which Hetzner firewalls do not filter.
}

resource "hcloud_server" "server" {
  count              = var.server_count
  name               = format("%s-server-%d", var.name, count.index + 1)
  server_type        = var.server_type
  image              = var.image
  location           = var.location
  ssh_keys           = [hcloud_ssh_key.admin.id]
  placement_group_id = hcloud_placement_group.servers.id
  firewall_ids       = [hcloud_firewall.nodes.id]
  labels             = merge(local.labels, { role = "server" })
  backups            = true
  delete_protection  = true
  rebuild_protection = true

  network {
    network_id = hcloud_network.this.id
    ip         = cidrhost(hcloud_network_subnet.nodes.ip_range, 10 + count.index)
  }

  public_net {
    ipv4_enabled = true
    ipv6_enabled = true
  }

  depends_on = [hcloud_network_subnet.nodes]
}

resource "hcloud_server" "agent" {
  count        = var.agent_count
  name         = format("%s-agent-%d", var.name, count.index + 1)
  server_type  = var.agent_type
  image        = var.image
  location     = var.location
  ssh_keys     = [hcloud_ssh_key.admin.id]
  firewall_ids = [hcloud_firewall.nodes.id]
  labels       = merge(local.labels, { role = "agent" })

  network {
    network_id = hcloud_network.this.id
    ip         = cidrhost(hcloud_network_subnet.nodes.ip_range, 100 + count.index)
  }

  public_net {
    ipv4_enabled = true
    ipv6_enabled = true
  }

  depends_on = [hcloud_network_subnet.nodes]
}

# Stable public address for the gateway. On Hetzner Cloud MetalLB L2 does not work (no ARP between
# VMs); assign this floating IP with the hcloud floating-IP controller or keepalived (see ansible
# role k3s_server, var gateway_vip). On bare metal / Proxmox use MetalLB instead.
resource "hcloud_floating_ip" "gateway" {
  type          = "ipv4"
  home_location = var.location
  name          = "${var.name}-gateway"
  labels        = local.labels
}

resource "hcloud_floating_ip_assignment" "gateway" {
  floating_ip_id = hcloud_floating_ip.gateway.id
  server_id      = hcloud_server.server[0].id
}
