---
'@cogitator-ai/memory': patch
'@cogitator-ai/neuro-symbolic': patch
'@cogitator-ai/types': patch
---

`findShortestPath` follows edges in their direction in every graph adapter, and the other way only when an edge is `bidirectional`. The Postgres adapter of `memory` already did. SQLite and the three adapters of `neuro-symbolic` walked every edge both ways, so they returned a path from Acme to Alice for "Alice works at Acme", and `findPath` described it as `Acme --[works_at]--> Alice`. The `find_graph_path` tool now tells the model to try the nodes the other way round when it finds nothing. The Neo4j adapter sends one query for each level of the search, and a start node that does not exist is an error there too.
