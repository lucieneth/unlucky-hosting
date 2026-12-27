[← Back to the README](../README.md)

# Development

You need Node.js 24 and git. It works on Windows and Linux. Never point it at real servers.

```sh
npm ci
npm run dev -- --fake
```

Open http://localhost:5173. The one-time code for the first account is in the terminal. With `--fake`, servers run as a small Node program that behaves like a Minecraft server, so neither Java nor the internet is needed. Everything is stored in `.dev`.

| Command | What it does |
| --- | --- |
| `npm run typecheck` | Checks types |
| `npm run test:unit` | Unit tests |
| `npm run test:integration` | The whole server side with the fake Minecraft server |
| `npm run test:e2e` | Main paths in a browser, on a desktop and on a phone |
| `npm run build` | Production build into `dist` |
| `npm run openapi` | Writes the description of the API |

```text
src/
  supervisor/   Runs the Minecraft servers. Does not depend on the web in any way
  server/       API, permissions, schedules, backups, downloads
  web/          The React application
  shared/       Types and zod schemas
deploy/         Start script of the image and files for TrueNAS
tests/
  fake-server/  The stand-in for a Minecraft server
```

Two processes run in the container. The supervisor owns the Minecraft servers and starts the web process. When the web process crashes or gets updated, the servers do not notice.

Two rules keep updates safe:

- Raise `PROTOCOL_VERSION` whenever the supervisor and the web process would no longer understand each other.
- Only add tables and columns to the database. After a failed update the previous version runs with the newer database.

**Releasing a version.** Raise `version` in `package.json`, merge it into `main` and push a tag with the same number, for example `v0.2.0`. GitHub then runs the tests, publishes the image for both processors and creates the release that the application tells people about.

Running from git with updates by a button is described in [docs/truenas-git.md](truenas-git.md).
