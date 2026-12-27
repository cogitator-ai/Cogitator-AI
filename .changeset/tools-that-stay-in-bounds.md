---
'@cogitator-ai/core': patch
'@cogitator-ai/types': patch
---

Fix what tests of the built-in tools against real servers and databases found.

Security:

- `sql_query` with `readOnly` lets no second statement through on PostgreSQL. A `COMMIT` hidden behind an `E'\''` string, a nested comment or a name with `$$` in it ended the read-only transaction. The server is now asked in a protocol that takes one statement only as well
- `recall` and `forget` leave out graph facts of other users, and `remember` notes whose fact it is in `metadata.userId`. Facts kept before have no user and stay shared. `forget` refuses an empty query, which deleted everything
- `list_tasks` and `cancel_task` see only the tasks of the run's user, and those kept without one
- `analyzeImage` downloads the image of a URL itself, from public hosts only, and gives it to the model as data. Local backends used to fetch any address a model named. `allowPrivateNetwork` and `fetch` work as in the other tools
- `generateImage` sends `OPENAI_API_KEY` to OpenAI only. With a `baseUrl` of another server pass its key as `apiKey`
- `github_api` refuses `.` and `..` in an owner, a repository or a path, which led to other endpoints
- A redirect to another site no longer takes `Proxy-Authorization` and `Host` along
- `regex_match` and `regex_replace` run in a worker thread that ends after 5 seconds or with the run, a pattern such as `(a+)+$` blocked the process
- `http_request`, `web_scrape`, robots.txt, images and audio stop downloading (and unpacking) at a limit instead of reading a body of any size into memory

Cancellation: search, GitHub, mail, image and audio requests also end with the run, or at their time limit, while the body is still coming. `sql_query` and `vector_search` on PostgreSQL end with the run.

Results:

- `sql_query` puts no `LIMIT` into a write that starts with `WITH` or into `SELECT ... INTO`, where it cut the write
- `http_request` keeps the numbers of a JSON body as the server wrote them, large ids used to lose digits, and reads text in the charset the server names
- `web_scrape` reads the charset of the page, keeps lines apart in text and the cells of tables in markdown, and resolves links from where a redirect led
- `github_api` lists a directory in `get_file` and says when a file is too large to have its text, it returned an empty one
- `send_email` lists `rejected` recipients of an SMTP server, and does not report a mail Resend took as failed, which made agents send it twice
- `calculator` reads `-2^2` as `-4` and refuses `10 20`, which it took for `1020`
- robots.txt: a `Sitemap` line between `User-agent` lines no longer drops the rules of the agents above it, and paths match in any percent-encoding
- `transcribeAudio` takes data URLs with parameters (`data:audio/webm;codecs=opus;base64,...`)
- `OLLAMA_HOST` without a port means port 11434, and a wildcard address `localhost`
- A connection every address of a host refused says why, and `web_search` survives a date it cannot compute

`image_base64` content parts take a `detail`, for the backends of OpenAI.
