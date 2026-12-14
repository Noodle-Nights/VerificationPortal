# Noodle Nights Verification Portal

See [README.md](README.md) for user-facing instructions.

## Local setup

Use an up-to-date Node.js 22 or later with npm. The app uses Express 4, express-session, Multer and sharp. Use one process per deployment. Sessions, uploads and verification codes are held in that process and disappear on restart.

```bash
git clone https://github.com/Noodle-Nights/VerificationPortal
cd VerificationPortal
npm ci --ignore-scripts
npm test
cp .env.example .env
npm run secret
```

Copy the generated secret into the ignored `.env` file. Keep it out of logs, screenshots and recordings. Configure a [Discord application](https://discord.com/developers/applications) with the callback URI below and enter your credentials locally.

| Variable | Value |
|---|---|
| `DISCORD_CLIENT_ID` | Discord application ID |
| `DISCORD_CLIENT_SECRET` | Discord application secret |
| `DISCORD_REDIRECT_URI` | Register the identical URL in Discord. For development use `http://localhost:3000/auth/discord/callback` |
| `DISCORD_GUILD_ID` | Official server ID |
| `DISCORD_REQUIRED_ROLE_ID` | Staff role ID, distinct from the guild ID |
| `SESSION_SECRET` | Random signing secret from `npm run secret` |
| `NODE_ENV` | `development` locally and `production` behind nginx |
| `PORT` | Default 3000, bound to 127.0.0.1 |

Run `npm run dev` for automatic restarts or `npm start` for a single instance. Open the same hostname and port used for the callback. Use synthetic images for testing. The integration suite injects a simulated Discord service and does not load `.env`.

## Access and retention

- [server.js](server.js) serves the public upload and status UI, static assets and build information. Staff HTML is outside the public directory. The API does not provide a submission list.
- [auth.js](auth.js) uses the [Discord OAuth2 authorization code flow](https://docs.discord.com/developers/topics/oauth2) with S256 PKCE, a single-use five-minute state tied to the initiating browser, and a fresh session ID before login. Scopes are `identify` and `guilds.members.read`.
- Staff must have a valid Discord user ID, membership in the configured guild and the required role. The server [checks current membership](https://docs.discord.com/developers/resources/user#get-current-user-guild-member) at login, on the staff page and on each staff API request. Losing access ends the session and removes its outstanding claims. Provider outages deny access until a check succeeds. Logout works independently of Discord availability.
- Server-side sessions expire after at most 30 minutes even if active. The server retains only the access token needed for checks, never sends it to the browser and requests revocation on session removal or graceful shutdown. Revocation is best effort. A crash or network failure can leave a Discord token valid until provider expiry. The server holds up to 2,000 login and staff sessions and sweeps expired entries every 30 seconds. Production requires HTTPS and a host-only `__Host-sid` cookie with Secure, HttpOnly and SameSite=Lax.
- [documents.js](documents.js) accepts one JPEG or PNG of at most 10 MiB, 50 megapixels and 16,000 pixels per side. It checks signatures and decoded format, then uses [sharp](https://sharp.pixelplumbing.com/api-output/#keepmetadata) to orient the photo, resize to fit 4096 × 4096, remove metadata and encode a JPEG. Four uploads can be processing at once. The limit of 500 entries includes pending, claimed and reviewed codes. A 512 MiB image budget covers retained buffers, transfers and upload reservations. Allow additional RAM for decoding, the runtime and networking.
- A UUID v4 is a private reference. Anyone with one can see the corresponding status and timing. Access to an image requires both the claiming staff ID and the original signed session. Claiming is irreversible, including if staff cancel the warning. A claim expires at the earliest of 15 minutes, the original 24-hour upload deadline or session expiry. Every read enforces the deadline even if a cleanup timer is delayed.
- The server detaches the image before sending the first response and zeroes the buffer when the response closes, even on a failed transfer. Unopened buffers are wiped on expiry or session removal. **Done** records only the review timestamp against the code for one hour. It does not record an age decision. A timed-out viewer does not automatically report success.
- The viewer clears the image on completion, expiry, sign-out or navigation. Access controls cannot recall an image already delivered to a browser. Buffer wiping cannot guarantee erasure of copies in managed memory, native libraries, caches or external systems.

## HTTP API

All POSTs require `X-Portal-Request: 1`. The app rejects mismatched browser origins and cross-origin Fetch Metadata on POST. Keep CORS disabled for this [custom header protection](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html#employing-custom-request-headers-for-ajaxapi). Send codes in JSON as `{"hash":"<uuid>"}` with `Content-Type: application/json`. The previous status, image and done URLs containing codes are retired. API responses use `private, no-store`.

| Method and route | Access | Purpose |
|---|---|---|
| GET `/` | Public | Upload and status UI |
| GET `/api/build` | Public | Year and short Git revision |
| POST `/api/upload` | Public | Multipart field `idImage`, returns a code and expiry |
| POST `/api/status` | Code | Pending, reviewing, reviewed or not found |
| GET `/staff/login` | Public | Login link and OAuth errors |
| GET `/auth/discord` | Public | Start login |
| GET `/auth/discord/callback` | Login session and valid state | Exchange code and validate membership |
| POST `/auth/discord/logout` | Staff session | Destroy session and clear cookie |
| GET `/staff` | Staff | Protected portal |
| GET `/api/staff/me` | Staff | Display name, user ID and avatar hash |
| GET `/api/staff/avatar` | Staff | Size-limited Discord CDN PNG |
| POST `/api/staff/lookup` | Staff and code | Claim a document |
| POST `/api/staff/image` | Claiming session and code | One image transfer |
| POST `/api/staff/done` | Claiming session and code | Confirm review after opening |

Application rate limits per client IP or IPv6 subnet are 5 uploads and 25 OAuth requests per 15 minutes, 40 status checks and 30 staff requests per 5 minutes, and 30 build requests per minute. nginx adds connection and request limits.

## Production deployment

### Upgrading an existing server

Schedule a quiet period. Restarting clears pending documents, review status and sessions. Deploy the backend and browser assets together. Purge any previously cached portal HTML and JavaScript from your reverse proxy or CDN. Clients must use the new POST routes and header above.

1. Check Node.js and the environment. Production startup requires valid Discord IDs, the client secret, an HTTPS callback ending in `/auth/discord/callback` and a signing secret of at least 32 characters. The proxy host must match the callback host.
2. Install the updated [nginx virtual host](nginx.conf) and [systemd unit](hetzner-cloud-init.yaml) separately from the Git checkout. Existing machines do not rerun cloud-init. Check the service user, paths and certificate permissions first.
3. Review access logs and upstream retention policies. Older URLs could include verification codes or OAuth parameters. Restrict access to existing logs and handle them under your retention policy. Disable CDN caching, request-body logging and debug tracing on the portal.
4. From the checkout, run `npm --cache .npm-cache ci --omit=dev --ignore-scripts` and `npm --cache .npm-cache test --ignore-scripts` as `nodeapp`. The deployment workflow uses the same checkout-local cache because older hosts created the account without a home directory. Keep optional dependencies enabled for sharp. Validate nginx, reload systemd and restart the portal. Confirm the full staff flow with a synthetic image.

### Troubleshooting HTTP 400 on the homepage

Set `NODE_ENV=production` and `DISCORD_REDIRECT_URI=https://verify.noodlenights.com/auth/discord/callback` in the server's `.env` for this deployment. Older systemd units read the mode directly from that file. An HTTPS callback now also enables production protections. Restart `verification-portal` after changing its environment. A restart clears in-memory submissions and sessions.

Check `journalctl -u verification-portal -n 50 --no-pager` for rejected host or HTTPS checks. The app logs each reason once per process. The nginx access log format in this repository records `upstream=400` when the app returns 400. Such responses can leave the nginx error log empty. The deployment job checks the homepage on loopback with the expected proxy headers after restart. Check the public URL separately to verify nginx and Cloudflare.

### New host

[hetzner-cloud-init.yaml](hetzner-cloud-init.yaml) provisions AlmaLinux 10 using distribution packages, creates `nodeapp` and installs the systemd unit. Finish configuring the host before enabling either service.

1. Keep port 22 restricted to your administration IP, port 443 restricted to Cloudflare and ports 80 and 3000 closed externally. Use Cloudflare Full (strict) and redirect HTTP to HTTPS at the edge.
2. Check out the repository at `/opt/secure-id-process` as `nodeapp`. Install locked packages and run the tests. Create `.env` with mode 0600, readable by systemd. The unit runs the app as `nodeapp` with a read-only system view, no new privileges, a zero core size limit and `MemorySwapMax=0`. Verify host swap, coredump collection and crash reporting separately.
3. Install your origin certificate at `/var/ssl/noodlenights/fullchain.pem` and restrict `privkey.pem` to root. Install [nginx.conf](nginx.conf) **once** at `/etc/nginx/conf.d/secureverify.conf` inside the distribution's HTTP configuration. Adjust the domain and paths to match the site.
4. Use nginx with HTTP/2 and the [real IP module](https://nginx.org/en/docs/http/ngx_http_realip_module.html). Keep trusted [IPv4](https://www.cloudflare.com/ips-v4) and [IPv6](https://www.cloudflare.com/ips-v6) networks synchronised with the firewall. The template overwrites forwarded addresses, omits URLs from access logs and disables [request and response buffering](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_request_buffering). Check any other upstream proxy separately.
5. Run `nginx -t`, `systemctl daemon-reload` and `systemctl enable --now verification-portal nginx`. Reload nginx if it was already running. Check service logs and verify that unauthenticated visits to `/staff` redirect to login.

### Deployment and SSH

The [deployment workflow](.github/workflows/deploy.yml) runs only for pushes to main on a self-hosted runner. Protect main, require review of workflow changes and restrict that runner to trusted deployments. The job checks the push revision against the remote branch, updates the checkout, installs locked dependencies with lifecycle scripts disabled and tests before restart. A failed test stops the restart. The checkout has already changed at that point, so restore a known-good release before a later restart. The workflow does not install host configuration.

The optional [SSH script](scripts/harden-ssh.sh) requires an existing root public key. Keep a working session and console access available. It installs an early drop-in, validates syntax and checks the effective key-only policy for root and nodeapp before reload. It restores its previous drop-in on validation failure. Check any address-specific Match rules and verify a new login before closing the original session.

The [original setup recording](https://asciinema.org/a/5VwWwCQrrXKWWhZB) and [firewall screenshot](docs/portal-firewall.png) document the historical setup.

## License

MIT © Noodle Nights
