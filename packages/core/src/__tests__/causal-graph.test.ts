import { describe, expect, it } from 'vitest';
import type { CausalGraphData, CausalNode } from '@cogitator-ai/types';
import {
  CausalGraphBuilder,
  CausalGraphImpl,
  dSeparation,
  findAllAdjustmentSets,
  findBackdoorAdjustment,
  findFrontdoorAdjustment,
  findMinimalSeparatingSet,
  getTripleType,
} from '../causal';
import { graphOf, idsOf } from './helpers/causal';

const node = (id: string): CausalNode => ({ id, name: id, variableType: 'observed' });
const edge = (id: string, source: string, target: string) => ({
  id,
  source,
  target,
  relationType: 'causes' as const,
  strength: 1,
  confidence: 1,
});

describe('CausalGraphImpl', () => {
  it.each<[string, (graph: ReturnType<typeof graphOf>) => void, string]>([
    ['a second node with the same id', (g) => g.addNode(node('A')), 'Node A already exists'],
    ['a loop on one node', (g) => g.addEdge(edge('e', 'A', 'A')), 'Self-loop not allowed: A'],
    ['a taken edge id', (g) => g.addEdge(edge('A->B', 'B', 'A')), 'Edge A->B already exists'],
    [
      'a second edge between two nodes',
      (g) => g.addEdge(edge('e', 'A', 'B')),
      'Edge from A to B already exists',
    ],
    [
      'an edge from an unknown node',
      (g) => g.addEdge(edge('e', 'X', 'A')),
      'Source node X does not exist',
    ],
    [
      'an edge to an unknown node',
      (g) => g.addEdge(edge('e', 'A', 'X')),
      'Target node X does not exist',
    ],
  ])('refuses %s and stays as it was', (_, change, message) => {
    const graph = graphOf('A->B');
    const before = graph.toData();

    expect(() => change(graph)).toThrow(message);

    expect(graph.toData()).toEqual(before);
  });

  it('removes a node together with its edges only', () => {
    const graph = graphOf('A->B B->C A->C');

    graph.removeNode('B');

    expect(idsOf(graph.getNodes())).toEqual(['A', 'C']);
    expect(graph.getEdges().map((e) => e.id)).toEqual(['A->C']);
    expect(idsOf(graph.getChildren('A'))).toEqual(['C']);
    expect(idsOf(graph.getParents('C'))).toEqual(['A']);
  });

  it('lets two nodes be connected again after their edge was removed', () => {
    const graph = graphOf('A->B');

    graph.removeEdge('A->B');
    expect(graph.getEdgeBetween('A', 'B')).toBeUndefined();
    expect(graph.getDescendants('A')).toEqual([]);
    expect(graph.getAncestors('B')).toEqual([]);

    graph.addEdge(edge('again', 'A', 'B'));
    expect(graph.getEdgeBetween('A', 'B')?.id).toBe('again');
  });

  it('walks to all ancestors and descendants, and not sideways', () => {
    const graph = graphOf('A->B A->C B->D C->D D->E X->E');

    expect(idsOf(graph.getAncestors('D'))).toEqual(['A', 'B', 'C']);
    expect(idsOf(graph.getDescendants('B'))).toEqual(['D', 'E']);
    expect(idsOf(graph.getAncestors('A'))).toEqual([]);
  });

  it('ends its walks in a graph with a cycle', () => {
    const graph = graphOf('A->B B->C C->A C->D');

    expect(idsOf(graph.getAncestors('D'))).toEqual(['A', 'B', 'C']);
    expect(idsOf(graph.getDescendants('A'))).toEqual(['A', 'B', 'C', 'D']);
    expect(graph.findPaths('A', 'D').map((path) => path.nodes)).toEqual([['A', 'B', 'C', 'D']]);
  });

  it('finds every directed path with the product of its strengths', () => {
    const graph = graphOf('A->B:causes:0.5 B->D:causes:0.4 A->D:causes:0.3 D->E');

    const paths = graph.findPaths('A', 'D');

    expect(paths.map((path) => path.nodes)).toEqual([
      ['A', 'B', 'D'],
      ['A', 'D'],
    ]);
    expect(paths[0].totalStrength).toBeCloseTo(0.2);
    expect(paths[0].edges.map((e) => e.id)).toEqual(['A->B', 'B->D']);
    expect(paths[1].totalStrength).toBeCloseTo(0.3);
    expect(graph.findPaths('D', 'A')).toEqual([]);
    expect(graph.findPaths('A', 'D', 1).map((path) => path.nodes)).toEqual([['A', 'D']]);
  });

  it('takes parents, children and the other parents of the children as the Markov blanket', () => {
    const graph = graphOf('G->P P->N N->C S->C C->D P->O');

    expect(idsOf(graph.getMarkovBlanket('N'))).toEqual(['C', 'P', 'S']);
  });

  it('sorts causes before their effects', () => {
    const order = graphOf('C->D B->C A->C A->B').topologicalSort();

    expect(order).toEqual(['A', 'B', 'C', 'D']);
  });

  it.each([
    ['a triangle', 'A->B B->C C->A', true],
    ['two nodes that cause each other', 'A->B B->A', true],
    ['a cycle behind a chain', 'A->B B->C C->D D->B', true],
    ['two ways to one node', 'A->B A->C B->D C->D', false],
  ])('sees whether %s is a cycle', (_, edges, cyclic) => {
    const graph = graphOf(edges);

    expect(graph.hasCycle()).toBe(cyclic);
    if (cyclic) expect(() => graph.topologicalSort()).toThrow('Graph contains a cycle');
    else expect(graph.topologicalSort()).toHaveLength(4);
  });

  it('gives out copies, a caller cannot change the graph through them', () => {
    const graph = graphOf('A->B:causes:0.5');

    graph.getNode('A')!.name = 'changed';
    graph.getNodes()[0].name = 'changed';
    graph.getEdges()[0].strength = 0;
    graph.getEdgeBetween('A', 'B')!.strength = 0;
    graph.clone().removeNode('A');

    expect(graph.getNode('A')?.name).toBe('A');
    expect(graph.getEdge('A->B')?.strength).toBe(0.5);
  });

  it('restores a saved graph with its dates and version', () => {
    const data: CausalGraphData = {
      id: 'saved',
      name: 'Saved',
      nodes: [
        { id: 'X', name: 'Treatment', variableType: 'treatment' },
        { id: 'Y', name: 'Outcome', variableType: 'outcome' },
      ],
      edges: [{ ...edge('e1', 'X', 'Y'), strength: 0.8, confidence: 0.9 }],
      createdAt: 100,
      updatedAt: 200,
      version: 7,
    };

    const restored = CausalGraphImpl.fromData(data);

    expect(restored.toData()).toEqual(data);
    restored.removeEdge('e1');
    expect(restored.toData().version).toBe(8);
  });
});

describe('getTripleType', () => {
  it.each([
    ['A->B B->C', 'chain'],
    ['B->A B->C', 'fork'],
    ['A->B C->B', 'collider'],
    ['A->B A->C', null],
  ])('names %s', (edges, type) => {
    expect(getTripleType(graphOf(edges), 'A', 'B', 'C')).toBe(type);
  });
});

describe('CausalGraphBuilder', () => {
  it('builds nodes with their roles and edges with their relations', () => {
    const graph = CausalGraphBuilder.create('roles', 'id-1')
      .treatment('t', 'T')
      .outcome('o', 'O')
      .confounder('c', 'C')
      .mediator('m', 'M')
      .instrumental('i', 'I')
      .collider('k', 'K')
      .latent('l', 'L')
      .variable('v', 'V')
      .withDomain('discrete', { values: [1, 2] })
      .withEquation({ type: 'linear', intercept: 1 })
      .from('t')
      .causes('m', { strength: 0.5, confidence: 0.6, mechanism: 'by hand' })
      .enables('o')
      .from('c')
      .prevents('o')
      .confounds('t')
      .from('m')
      .mediates('o')
      .moderates('k')
      .connect('i', 't', 'causes', { strength: 0.2 })
      .edge('l', 'causes', { timelag: 5 })
      .build();

    expect(graph.id).toBe('id-1');
    expect(graph.getNodes().map((n) => n.variableType)).toEqual([
      'treatment',
      'outcome',
      'confounder',
      'mediator',
      'instrumental',
      'collider',
      'latent',
      'observed',
    ]);
    expect(graph.getNode('v')).toMatchObject({
      domain: { type: 'discrete', values: [1, 2] },
      equation: { type: 'linear', intercept: 1 },
    });
    expect(graph.getEdges().map((e) => [e.source, e.relationType, e.target])).toEqual([
      ['t', 'causes', 'm'],
      ['t', 'enables', 'o'],
      ['c', 'prevents', 'o'],
      ['c', 'confounds', 't'],
      ['m', 'mediates', 'o'],
      ['m', 'moderates', 'k'],
      ['i', 'causes', 't'],
      ['m', 'causes', 'l'],
    ]);
    expect(graph.getEdgeBetween('t', 'm')).toMatchObject({
      strength: 0.5,
      confidence: 0.6,
      mechanism: 'by hand',
    });
    expect(graph.getEdgeBetween('t', 'o')).toMatchObject({ strength: 1, confidence: 1 });
    expect(graph.getEdgeBetween('i', 't')).toMatchObject({ strength: 0.2, confidence: 1 });
    expect(graph.getEdgeBetween('m', 'l')?.timelag).toBe(5);
  });

  it.each<[string, () => unknown, string]>([
    ['an edge', () => CausalGraphBuilder.create('g').causes('B'), 'No current node'],
    ['a domain', () => CausalGraphBuilder.create('g').withDomain('binary'), 'No current node'],
    [
      'an equation',
      () => CausalGraphBuilder.create('g').withEquation({ type: 'linear' }),
      'No current node',
    ],
    ['an unknown node', () => CausalGraphBuilder.create('g').from('A'), 'Node A does not exist'],
  ])('refuses %s before there is a node for it', (_, build, message) => {
    expect(build).toThrow(message);
  });
});

describe('d-separation', () => {
  it.each<[string, string, string, string, string[], boolean]>([
    ['a chain', 'A->B B->C', 'A', 'C', [], false],
    ['a chain given its middle', 'A->B B->C', 'A', 'C', ['B'], true],
    ['a chain read backwards given its middle', 'A->B B->C', 'C', 'A', ['B'], true],
    ['a fork', 'B->A B->C', 'A', 'C', [], false],
    ['a fork given the common cause', 'B->A B->C', 'A', 'C', ['B'], true],
    ['a collider', 'A->B C->B', 'A', 'C', [], true],
    ['a collider given the common effect', 'A->B C->B', 'A', 'C', ['B'], false],
    ['a collider given what follows from it', 'A->B C->B B->D D->E', 'A', 'C', ['E'], false],
    ['a collider without what follows from it', 'A->B C->B B->D', 'A', 'C', [], true],
    ['a long chain given one link', 'A->B B->C C->D D->E', 'A', 'E', ['D'], true],
    ['the M graph', 'U->X U->M V->M V->Y', 'X', 'Y', [], true],
    ['the M graph given its middle', 'U->X U->M V->M V->Y', 'X', 'Y', ['M'], false],
    ['the M graph given its middle and a cause', 'U->X U->M V->M V->Y', 'X', 'Y', ['M', 'V'], true],
    ['a direct effect given everything else', 'X->Y Z->X Z->Y', 'X', 'Y', ['Z'], false],
    ['two graphs without a connection', 'A->B C->D', 'A', 'D', [], true],
  ])('decides %s', (_, edges, x, y, given, separated) => {
    expect(dSeparation(graphOf(edges), x, y, given).separated).toBe(separated);
  });

  it('tells the open paths from the blocked ones and names what blocks', () => {
    const result = dSeparation(graphOf('X->Y Z->X Z->W W->Y X->C Y->C'), 'X', 'Y', ['Z', 'W']);

    expect(result.paths).toHaveLength(3);
    expect(result.openPaths.map((path) => path.nodes)).toEqual([['X', 'Y']]);
    expect(result.paths.map((path) => path.isBlocked)).toEqual(
      result.paths.map((path) => path.nodes.length > 2)
    );
    expect(result.blockedPaths.map((path) => [path.nodes, path.blockingNodes])).toEqual([
      [
        ['X', 'Z', 'W', 'Y'],
        ['Z', 'W'],
      ],
      [['X', 'C', 'Y'], ['C']],
    ]);
  });

  it('counts a connection of any length', () => {
    const chain = graphOf(Array.from({ length: 11 }, (_, i) => `n${i}->n${i + 1}`).join(' '));

    expect(dSeparation(chain, 'n0', 'n11').separated).toBe(false);
    expect(dSeparation(chain, 'n0', 'n11', ['n5']).separated).toBe(true);
  });

  it('looks at every pair of two sets', () => {
    const graph = graphOf('A->C B->D');

    expect(dSeparation(graph, ['A'], ['B', 'D']).separated).toBe(true);
    expect(dSeparation(graph, ['A', 'B'], ['C']).separated).toBe(false);
    expect(dSeparation(graph, ['A', 'B'], ['D']).separated).toBe(false);
  });
});

describe('findMinimalSeparatingSet', () => {
  it.each<[string, string, string[] | null]>([
    ['nothing for independent variables', 'X->C Y->C', []],
    ['the common cause', 'Z->X Z->Y W->Z', ['Z']],
    ['all common causes', 'A->X A->Y B->X B->Y', ['A', 'B']],
    ['no set for a direct effect', 'X->Y Z->X Z->Y', null],
  ])('finds %s', (_, edges, set) => {
    expect(findMinimalSeparatingSet(graphOf(edges), 'X', 'Y')).toEqual(set);
  });

  it('leaves out forbidden variables', () => {
    const graph = graphOf('X->A A->B B->Y');

    expect(findMinimalSeparatingSet(graph, 'X', 'Y', new Set(['A']))).toEqual(['B']);
    expect(findMinimalSeparatingSet(graph, 'X', 'Y', new Set(['A', 'B']))).toBeNull();
  });
});

describe('backdoor adjustment', () => {
  it.each<[string, string, string[] | null]>([
    ['the confounder', 'Z->X Z->Y X->Y', ['Z']],
    ['every confounder that is needed', 'A->X A->Y B->X B->Y X->Y', ['A', 'B']],
    ['one variable that blocks a longer way around', 'U->Z Z->X U->Y X->Y', ['U']],
    ['nothing without confounding, not the mediator', 'X->M M->Y', []],
    ['nothing for a common effect, which would open a path', 'X->Y X->C Y->C', []],
    ['nothing in the M graph, whose middle would open a path', 'U->X U->M V->M V->Y X->Y', []],
    ['no set when the outcome causes the treatment', 'Y->X', null],
  ])('adjusts for %s', (_, edges, variables) => {
    const adjustment = findBackdoorAdjustment(graphOf(edges), 'X', 'Y');

    expect(adjustment?.variables ?? null).toEqual(variables);
  });

  it('never adjusts for what nobody can observe', () => {
    const latent = { U: { variableType: 'latent' as const } };

    expect(findBackdoorAdjustment(graphOf('U->X U->Y X->Y', latent), 'X', 'Y')).toBeNull();
    expect(
      findBackdoorAdjustment(graphOf('U->Z Z->X U->Y X->Y', latent), 'X', 'Y')?.variables
    ).toEqual(['Z']);
    expect(findAllAdjustmentSets(graphOf('U->X U->Y X->Y', latent), 'X', 'Y')).toEqual([]);
  });

  it('writes the formula of the adjustment', () => {
    expect(findBackdoorAdjustment(graphOf('Z->X Z->Y X->Y'), 'X', 'Y')).toMatchObject({
      type: 'backdoor',
      formula: 'P(Y|do(X)) = Σ_{Z} P(Y|X, Z) P(Z)',
      isMinimal: true,
      isValid: true,
    });
  });

  it('has no answer for a variable the graph does not know', () => {
    const graph = graphOf('X->Y');

    expect(findBackdoorAdjustment(graph, 'X', 'Q')).toBeNull();
    expect(findBackdoorAdjustment(graph, 'Q', 'Y')).toBeNull();
    expect(findFrontdoorAdjustment(graph, 'X', 'Q')).toBeNull();
    expect(findFrontdoorAdjustment(graph, 'Q', 'Y')).toBeNull();
  });
});

describe('frontdoor adjustment', () => {
  it('uses the variable that carries the whole effect', () => {
    expect(findFrontdoorAdjustment(graphOf('X->M M->Y'), 'X', 'Y')).toMatchObject({
      variables: ['M'],
      type: 'frontdoor',
      formula: "P(Y|do(X)) = Σ_{M} P(M|X) Σ_{X'} P(Y|M, X') P(X')",
    });
  });

  it('works around a common cause nobody can observe', () => {
    const latent = { U: { variableType: 'latent' as const } };
    const variables = (edges: string) =>
      findFrontdoorAdjustment(graphOf(edges, latent), 'X', 'Y')?.variables;

    expect(variables('U->X U->Y X->M M->Y')).toEqual(['M']);
    expect(variables('U->M U->Y X->M M->Y')).toBeUndefined();
  });

  it('needs all mediators when the effect takes several ways', () => {
    expect(findFrontdoorAdjustment(graphOf('X->M X->N M->Y N->Y'), 'X', 'Y')?.variables).toEqual([
      'M',
      'N',
    ]);
  });

  it.each([
    ['part of the effect is direct', 'X->M M->Y X->Y'],
    ['the treatment has no effect', 'M->Y M->X'],
    ['the confounder reaches the mediator as well', 'U->X U->M U->Y X->M M->Y'],
  ])('does not apply when %s', (_, edges) => {
    expect(findFrontdoorAdjustment(graphOf(edges), 'X', 'Y')).toBeNull();
  });
});

describe('findAllAdjustmentSets', () => {
  it('lists every valid backdoor set once and marks the smallest ones', () => {
    const sets = findAllAdjustmentSets(graphOf('Z->X Z->Y X->Y W->Y X->D'), 'X', 'Y');

    expect(sets.map((set) => [set.variables, set.isMinimal])).toEqual([
      [['Z'], true],
      [['Z', 'W'], false],
    ]);
  });

  it('stops at the largest size asked for and includes the frontdoor set', () => {
    const graph = graphOf('X->M M->Y A->Y B->Y');

    expect(findAllAdjustmentSets(graph, 'X', 'Y', 1).map((s) => [s.type, s.variables])).toEqual([
      ['backdoor', []],
      ['frontdoor', ['M']],
      ['backdoor', ['A']],
      ['backdoor', ['B']],
    ]);
  });
});
