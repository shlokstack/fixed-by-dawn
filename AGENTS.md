# Working in this repo
- docs/SPEC.md is the source of truth. Keep code small, readable, and free of SonarQube smells.
- Omega's types are in node_modules/@future-agi/omega-core; read them rather than guess an API.
  Never install anything from the @omega npm scope.
- Run `npm test` before finishing. Fix causes; never weaken or skip a test.
- Never fake logs, results or timestamps. Do not push, publish or create remote resources.
- Do not touch files outside this repo.
