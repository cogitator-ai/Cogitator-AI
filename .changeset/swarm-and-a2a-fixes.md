---
'@cogitator-ai/swarms': patch
'@cogitator-ai/a2a': patch
---

Swarms:

- Negotiation: `turnOrder: 'priority'` and `'dynamic'` decide who speaks first, they had no effect before. `weights` come before the `weight` of an agent, as in the other strategies. `majority-rules` without any offer is a deadlock, not an agreement without terms.
- Pipeline: a gate that goes back to the first stage gives it the task again together with the gate's output, not the output alone.
- Auction: a negative score counts as 0 instead of 0.5, and a score after a bold `**SCORE:**` is read.
- Consensus: votes that differ only in a space after the punctuation count as one decision. `get_consensus_status` judges `wouldReachConsensus` as the strategy does: by all who may vote, not on a tie, and unanimity as unanimity.
- An aborted swarm no longer waits out the delay before a retry.
- A limit of 0 gives no messages and no blackboard history instead of all, and `maxCostPerRun: 0` keeps the assessor to free models where it has them.

A2A:

- Canceling a task while its blocking `message/send` runs answers the send with the canceled task instead of error -32002.
- The Fastify adapter answers a body over the limit with 413, as Express and Koa do.
