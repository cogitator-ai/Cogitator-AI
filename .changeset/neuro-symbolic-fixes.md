---
'@cogitator-ai/neuro-symbolic': patch
---

**Agents stay apart in the graph:** `multiHopQuery` and the `query_graph` tool no longer hand out nodes of another agent that an edge leads to.

Logic:

- A search cut off at `maxDepth` is no longer taken for a "no": `\+`, `forall/2` and if-then-else fail then, and an answer that may be incomplete says so
- A plain "no" is an answer (`false.`), not an error, in `getLogicSolutions` and in the `query_logic` tool
- Your clauses answer where a builtin of the same name has none (`length(amazon, 6400)`), and a fact that a control construct or an operator hides is an error on load
- Clauses with `;` or `->` in the body, and the atoms `{}` and `[]`, print so that they read back the same
- Lists of thousands of elements unify, `length/2` and `append/3` work with open lists, lists sort by element, bitwise operators keep integers above 32 bits
- Queries in backticks and lists are read out of a model's answer, prose is not

Constraints: the built-in solver now agrees with Z3 on integer division, remainders, bit-vectors, guards against a division by zero and type errors. An objective without a bound is `unknown`, not a random number.

Planning: quantifiers look at the whole range, a repair respects `maxPlanLength` and lists what it did, a left-out parameter has its default, and an invariant is not called satisfied when the plan was not checked to its end.

Graph: `COUNT` of nothing is 0, `LIMIT 0` gives nothing, merging keeps a relation of a node to itself. Neo4j: deleting a missing item fails, `namePattern` finds a part of a name, large counts are right, and a failed `connect()` leaves nothing open.
