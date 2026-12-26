---
'@cogitator-ai/deploy': patch
---

Security: the registry credentials of `.npmrc`, `.yarnrc.yml` and `bunfig.toml` ended up in the final image, where anyone who can pull it could read them. The install still gets them, and a build stage now takes them out, so no layer of the image has them. Rotate a token that was in a published image. `.env` files in subdirectories stay out of the build context too.

- `destroy` throws when `cogitator.yml` cannot be read. It fell back to the name in `package.json`, which could be another Fly app
- `destroy` on Fly refuses an app name `flyctl` would read as a flag
- `DeployOptions.env` reaches the preflight and the deploy, and custom providers get it as the last argument
- A volume list `flyctl` prints with other text no longer counts as empty, which created a second volume
- Volumes whose names would become one (`my-data` and `my_data`) fail the preflight instead of sharing their data
- A detected `REDIS_URL` or `DATABASE_URL` of this machine no longer replaces the URL of the service the Compose stack runs
- Local packages in `optionalDependencies`, `overrides` and `resolutions` are copied before the install, and a directory with a space in its name no longer breaks the build
- Odd variable names in `env` and a health path with `&` are quoted
- The registry may be given with `https://`, and the `docker login` hint names the right host
