# Remote Server Setup — devspace.stellarlink.co

Server: `root@129.204.158.228` (alias: `tx2`)

## Prerequisites

- SSH access to the server
- DNS control for `stellarlink.co` zone

## Step 1: DNS

Add an A record:

```
devspace.stellarlink.co.  A  129.204.158.228
```

Verify propagation:
```bash
dig +short devspace.stellarlink.co
# Expected: 129.204.158.228
```

## Step 2: FRP Server

Ensure port 18777 is in the frps `allowPorts` list:

```bash
ssh tx2 'grep -A10 allowPorts /etc/frp/frps-geo.toml'
# Should include: { start = 18777, end = 18777 }
```

If missing, add `{ start = 18777, end = 18777 },` and restart frps:
```bash
ssh tx2 'systemctl restart frps'
```

## Step 3: Caddy

Add the following to `/etc/caddy/Caddyfile`:

```caddyfile
devspace.stellarlink.co {
	reverse_proxy 127.0.0.1:18777
}
```

Apply:
```bash
ssh tx2 'caddy reload --config /etc/caddy/Caddyfile'
```

## Step 4: Verify

```bash
# After devspace serve is running locally with frpc tunnel:
curl -s https://devspace.stellarlink.co/healthz
# Expected: {"ok":true,"name":"devspace"}
```

## Rollback

Remove the Caddy block and reload:
```bash
ssh tx2 'caddy reload --config /etc/caddy/Caddyfile'
```
