# WaveSync

A Spotify visualizer built with Vue 2. WaveSync reads what you're playing in Spotify and draws a real-time canvas visualization synced to the track.

It is a fully static site. There is no backend and no client secret. Login uses the Spotify [Authorization Code with PKCE](https://developer.spotify.com/documentation/web-api/tutorials/code-pkce-flow) flow in the browser, and the built files can be hosted anywhere that serves static files. These instructions cover Netlify.

## How it works

- **Login:** the browser runs the PKCE flow against Spotify and requests one scope, `user-read-playback-state`. Tokens are kept in `sessionStorage` and are cleared when the tab closes.
- **Playback state:** the app polls the Spotify Web API for the currently playing track.
- **Audio features:** Spotify removed its `audio-features` and `audio-analysis` endpoints for new apps on 2024-11-27. WaveSync gets tempo, energy and loudness from [ReccoBeats](https://reccobeats.com) instead. ReccoBeats needs no API key and is called directly from the browser. The beat, bar and section timeline is generated from those values, so it is an approximation of the track and not Spotify's own analysis.

## Requirements

- Node.js and npm. The project is built with Vue CLI 5; Node 22 is known to work.
- A Spotify account (free or Premium) to create the developer app.
- A Netlify account, if you want to deploy it.

## 1. Create the Spotify app

1. In the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard/), create an app. Select **Web API** when asked which APIs it will use.
2. Copy the app's **Client ID**. You don't need the Client Secret and should not put it anywhere in this project.
3. Add these **Redirect URIs** to the app, exactly as written, and save:

   ```
   https://<your-domain>/callback
   http://127.0.0.1:8080/callback
   ```

   - Replace `<your-domain>` with the domain your site will be served from (for example `my-wavesync.netlify.app` or your own custom domain). It must be `https`.
   - Spotify no longer accepts `http://localhost` as a redirect URI. Use the loopback IP `127.0.0.1` for local development.
   - The value must match `VUE_APP_REDIRECT_URI` character for character, including the scheme and the `/callback` path.

4. Apps start in Spotify's **Development mode**, where only users you add under **User Management** in the app settings can log in (Spotify limits this to a small number of users). To open the app to everyone you need to request an extension from Spotify.

## 2. Configuration

WaveSync reads two build-time environment variables. Both are required.

| Variable | Description |
| --- | --- |
| `VUE_APP_SPOTIFY_CLIENT_ID` | The Client ID of your Spotify app. |
| `VUE_APP_REDIRECT_URI` | The full redirect URL registered in Spotify, ending in `/callback`. |

Vue CLI copies `VUE_APP_*` variables into the JavaScript bundle at build time. They are public once deployed, which is fine for a Client ID and a redirect URL. Never add secrets under the `VUE_APP_` prefix.

`npm run build` fails with `Missing required build-time config: <name>` if either variable is missing or empty. The app also checks the values when it loads.

## 3. Run locally

1. Install dependencies:

   ```bash
   npm install
   ```

2. Create your env file from the template:

   ```bash
   cp .env.example .env
   ```

3. Edit `.env` (it is git-ignored):

   ```
   VUE_APP_SPOTIFY_CLIENT_ID=your_client_id_here
   VUE_APP_REDIRECT_URI=http://127.0.0.1:8080/callback
   ```

   `.env.example` currently lists `http://localhost:8080/callback` as the default redirect URI. Change it to the `127.0.0.1` form above so it matches what you registered with Spotify.

4. Start the dev server:

   ```bash
   npm run serve
   ```

5. Open <http://127.0.0.1:8080>, not `localhost`. The login flow stores state in `sessionStorage`, which is tied to the exact origin, so you must start and finish login on the same host as your redirect URI.
6. Log in with your Spotify account and play a song in any Spotify client. The visualizer takes a moment to sync before it starts.

Restart the dev server after changing `.env`.

## 4. Deploy to Netlify

1. Push the repository to GitHub, GitLab or Bitbucket, then in Netlify choose **Add new site → Import an existing project** and select it.
2. The build settings come from `netlify.toml`, so you don't need to enter them:
   - Build command: `npm run build`
   - Publish directory: `dist`
3. Under **Site configuration → Environment variables**, set:

   ```
   VUE_APP_SPOTIFY_CLIENT_ID=<your client id>
   VUE_APP_REDIRECT_URI=https://<your-domain>/callback
   ```

4. Deploy. Because the values are baked in at build time, you must trigger a new deploy after changing either variable.
5. If you use a custom domain, add it in Netlify under **Domain management**, then make sure `VUE_APP_REDIRECT_URI` and the Redirect URI in the Spotify dashboard both use that domain.

### Single-page-app routing

WaveSync uses vue-router in history mode, so routes such as `/callback` and `/visualizer` have no matching file on disk. A rewrite rule serves `index.html` for every path. It is set in `netlify.toml`, with a backup copy in `public/_redirects`:

```
/*  /index.html  200
```

If you host somewhere other than Netlify, add the equivalent fallback rule for that host.

### Optional: update the page metadata

The Open Graph tags in `public/index.html` (`og:url` and `og:image`) still point at an old Heroku address. Change them to your own domain if you want link previews to work. The preview image is `public/images/thumb.jpg`.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run serve` | Start the local dev server on port 8080. |
| `npm run build` | Build the production bundle into `dist`. Requires both env vars. |
| `npm run lint` | Lint the source. |
| `npm run test:unit` | Run the Jest unit and property-based tests. |

Tests supply their own default values for the two env vars (see `tests/setup-env.js`), so they don't need a `.env` file.

## Troubleshooting

- **`INVALID_CLIENT: Invalid redirect URI`:** the value of `VUE_APP_REDIRECT_URI` in the running or deployed build doesn't exactly match a Redirect URI saved in the Spotify dashboard. Check the scheme, host, port and `/callback` path. On Netlify, redeploy after fixing the variable.
- **Login works for you but not for friends:** the Spotify app is in Development mode. Add their Spotify account emails under **User Management**.
- **`Missing required build-time config` during build:** set the named variable in `.env` (local) or in the Netlify environment variables.
- **404 on `/callback` after login:** the SPA rewrite rule isn't active on your host.
- **Login loops or reports a state mismatch locally:** you started on `localhost` but were redirected to `127.0.0.1`, or the reverse. Use `127.0.0.1` for both.
- **Visualizer looks generic for some tracks:** if ReccoBeats can't find the track or the request fails, WaveSync falls back to a built-in static animation instead of stopping.
