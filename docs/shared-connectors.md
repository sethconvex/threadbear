# Shared connections

Open **Settings > Connectors > Add service**. Pick a service, click **Connect**
if it asks you to sign in, then **Refresh**. DeepWiki works without a login.
A new thread can now use that service on this runner. If you change providers
in a thread, Threadbear automatically shares the services the host allows
for the new provider, if it accepts HTTP MCP servers. A running session may
keep its old tool list until it restarts.
**Remove** stops serving that connection. To sign out as well, use **Manage**
before removing it.

The setup list and the Updates panel offer this once. **Skip** dismisses both.
An existing PlugBear gateway keeps its connections and policy. Threadbear
doesn't move its accounts or edit any provider settings. Avoid adding a service
twice while migrating. Switch one at a time and check its tools in a fresh
thread before retiring your previous connection.

## Where the settings live

The paths below start at `secrets/shared-connectors/` inside the runner's
data folder. Treat that whole folder as private. The runner reads each file
from `config/` if present and otherwise uses the [bundled examples](../runner/src/connector-engine/config).
Only services added in Settings run. File changes take effect at the next
host start, except for the runner allowlist, which is checked on every request.

- For Gmail or Calendar, enable the corresponding API in your Google Cloud
  project. Create a Web application OAuth client with the redirect URI
  `http://127.0.0.1:8796/oauth/callback` or your shared HTTPS origin followed
  by `/oauth/callback`. Save its downloaded JSON privately as
  `secrets/clients/google.json` here. Both services use that Google login.
- To add your own HTTPS MCP server, copy the
  [service list](../runner/src/connector-engine/config/upstreams.example.json)
  to `config/upstreams.json` and add an entry like the one below. For a bearer
  service the matching file is `secrets/upstream-tokens/example`. Keep secrets
  out of the URL and the service list. Use Settings > Plugins for local commands.

```json
{"id":"example","title":"Example","prefix":"example","type":"http","url":"https://example.org/mcp","auth":{"type":"bearer"}}
```

## Limit accounts by provider

By default, providers share the same services. To limit them, create
`config/provider-access.json` on the host. Give each provider either
`"*"` for all enabled services or a list of exact service IDs. For example,

```json
{"claude":["gmail"],"codex":"*","grok":["gcal"]}
```

In this example Claude gets only Gmail, Codex gets all enabled services and
Grok gets only Calendar. Providers missing from the file get no services.
Use a separate ID for each account. Adding another account leaves explicit
lists unchanged. An invalid file stops the host from starting.

The host applies these limits automatically when a session starts. A remote
runner can only use services that its own entry in `runners.json` also allows.
Upgrade the host first, then add `"sendProvider":true` alongside `origin` in
each updated client’s `config/remote.json`. Restart each client runner before
turning on limits and restarting the host. Older hosts reject this field
in signed requests. Clients that omit the provider get
no services on a restricted host.

These limits cover Threadbear's shared tools. Other plugins, a provider's own
connections and messages already in the thread are separate. Switching
providers doesn't ask for approval. The new provider can only check or use
a pending approval for an account it can access. Existing remote sessions
keep their own signed grants until expiry or runner revocation.

## Who can approve a call

The [default policy](../runner/src/connector-engine/config/policy.example.json)
asks about tools with names such as send and delete. Check the names your
server uses. To require approval for every call on a new service, put
`{"tool":"example__*","action":"ask"}` first in the rules in your copy at
`config/policy.json`. Local requests appear as one-time approvals in the
thread. When switching providers, keep the approval ID to check the same
request. Repeating a completed send is a new request.

## Share from an always-on runner

Use a machine you trust to host your sign-ins. The local setup above works
without any additional software. For access from another machine, this
version supports an existing private Tailscale network. Keep the host online.

1. On the host, point Tailscale Serve at `http://127.0.0.1:8796`. Use an
   unused HTTPS port and keep the service private. In `config/settings.json`
   set `mode` to `tailscale`, `port` to `8796`, `publicUrl` to the HTTPS
   origin of that service and `adminLogins` to an array containing your
   Tailscale login. Set this up before connecting the services.
2. On each client runner put `{"origin":"https://host.example.ts.net:8443"}`
   in `config/remote.json` with your host's actual origin, without a trailing
   slash. This selects the host instead of starting a local one. After the
   runner starts, copy the public value from `config/runner.pub`.
3. On the host put a list in `config/runners.json` with one entry per
   approved runner, as below. List the exact service IDs it may use.
   Removing that entry revokes access on the next request.

```json
[{"name":"Laptop","publicKey":"PASTE_PUBLIC_VALUE_HERE","services":["gmail","gcal"]}]
```

Open a new thread on the client and ask which connectors are available.
The host checks each session grant for up to 12 hours. Start a new session
to renew it. Remote approvals open on the host's private approval page.
Local duplicate detection currently covers Gmail's List labels on Codex.
Different accounts, uncertain matches, other providers and remotely
shared tools stay as they are.
