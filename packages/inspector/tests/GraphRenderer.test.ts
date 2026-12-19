import { fitCollapsedGroupLabel, graphLabelFontSize } from '../src/panelGraphVisuals.ts';
import { updateElementData } from '../src/panelCytoscapeGraphRenderer.ts';
import { lightVariables } from '../src/themeDefinitions.ts';
import assert from 'node:assert/strict';
import test from 'node:test';

import cytoscape, { type Core, type CytoscapeOptions } from 'cytoscape';
import ELK from 'elkjs/lib/elk.bundled.js';

import { TextureAccess } from './accessKinds.ts';
import { createLegacyDebugViewModel, type LegacyFrameGraphCapture } from './legacySnapshotFixture.ts';
import {
    CytoscapeGraphRenderer,
    createCytoscapeEdgeRouteData,
    createElkLayoutGraph,
    createGraphStyles,
    expandedGroupLabelMaxWidth,
    graphEdgeDisplayLabel,
    graphLayoutGeometryKey,
    isOverviewGraphScale,
    layoutGraphScene,
    type GraphLayoutResult,
    type GraphRendererEnvironment,
    type GraphEdgeRoute,
} from '../src/panelCytoscapeGraphRenderer.ts';
import type { GraphRenderRequest } from '../src/panelGraphRenderer.ts';
import { createGraphScene, graphGroupElementId, selectionKey } from '../src/panelGraphScene.ts';
import { resolveGraphScene } from '../src/panelGraphView.ts';
import { createGraphLegend, GRAPH_VISUAL_THEME, GRAPH_GEOMETRY, nodeDimensions } from '../src/panelGraphVisuals.ts';
import type { GraphViewState, Selection } from '../src/panelTypes.ts';
import { createGraphVisualTheme, defaultThemeValue, FRAME_GRAPH_DEBUG_VISUAL_THEME } from '../src/panelVisualTheme.ts';

test('all graph categories preserve opaque high-contrast text and fills across interaction states', () => {
    const theme = GRAPH_VISUAL_THEME;
    const categories = [
        ['render', 'pass', 'render'], ['compute', 'pass', 'compute'], ['copy', 'pass', 'copy'],
        ['clear', 'pass', 'clear-buffer'], ['command', 'pass', 'command'], ['external', 'pass', 'external-submission'],
        ['declaration', 'resource', ''], ['output', 'root', ''],
    ] as const;
    const core = cytoscape({ headless: true, styleEnabled: true, style: createGraphStyles(),
        elements: categories.map(([id, kind, passKind]) => ({ data: { id, kind, passKind, width: 184, height: 58, displayLabel: 'Readable text' } })),
    });
    const rgb = (value: string): number[] => value.startsWith('#')
        ? value.slice(1).match(/../g)!.map((part) => parseInt(part, 16))
        : value.match(/[\d.]+/g)!.slice(0, 3).map(Number);
    const blend = (front: string, back: string, alpha: number) => rgb(front).map((v, i) => Math.round(v * alpha + rgb(back)[i]! * (1 - alpha)));
    const luminance = (value: number[]) => value.map((v) => v / 255)
        .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
    const contrast = (a: number[], b: number[]) => (Math.max(luminance(a), luminance(b)) + 0.05) / (Math.min(luminance(a), luminance(b)) + 0.05);
    try {
        for (const state of ['', 'semantic-hover', 'semantic-selected', 'semantic-hover semantic-selected']) {
            core.nodes().removeClass('semantic-hover semantic-selected').addClass(state);
            for (const [id] of categories) {
                const node = core.getElementById(id);
                const fill = rgb(node.style('background-color'));
                assert.deepEqual(fill, blend(theme[id].stroke, theme.canvas, 0.18));
                assert.deepEqual(rgb(node.style('color')), rgb(theme.text));
                assert.equal(node.style('text-opacity'), '1');
                assert.equal(node.style('background-opacity'), '1');
                assert.equal(node.style('opacity'), '1');
                assert.ok(contrast(rgb(node.style('color')), fill) >= 7, `${id} ${state} text`);
                for (const background of [fill, rgb(theme.canvas), rgb(theme.group.fill), rgb(theme.group.alternateFill)]) {
                    assert.ok(contrast(rgb(node.style('border-color')), background) >= 3, `${id} ${state} border`);
                }
                // Legend symbols use a 20% tint; surrounding toolbar uses the surface token.
                assert.ok(contrast(rgb(theme[id].stroke), blend(theme[id].stroke, theme.canvas, 0.2)) >= 3);
                assert.ok(contrast(rgb(theme[id].stroke), rgb(FRAME_GRAPH_DEBUG_VISUAL_THEME.surface)) >= 3);
            }
        }
        for (const background of ['surface', 'surfaceRaised', 'surfaceHover', 'panel'] as const) {
            for (const text of ['text', 'textSecondary', 'muted'] as const) {
                assert.ok(contrast(rgb(FRAME_GRAPH_DEBUG_VISUAL_THEME[text]), rgb(FRAME_GRAPH_DEBUG_VISUAL_THEME[background])) >= 4.5);
            }
        }
        for (const background of [theme.canvas, theme.group.fill, theme.group.alternateFill]) {
            assert.ok(contrast(blend(theme.dependency.ordering, background, 0.72), rgb(background)) >= 3);
            assert.ok(contrast(blend(theme.dependency.value, background, 0.82), rgb(background)) >= 3);
            assert.ok(contrast(rgb(theme.group.stroke), rgb(background)) >= 3);
        }
        assert.equal(theme.texture.stroke, '#f5a2c0');
        assert.equal(theme.buffer.stroke, '#73daca');
    } finally { core.destroy(); }
});

test('converts nested compound groups and cross-hierarchy dependencies for ELK', async () => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const [outer, inner] = snapshot.debugGroups;
    const scene = createGraphScene(snapshot, {

        groupsEnabled: true,
        expandedGroupPaths: new Set([outer!.pathKey, inner!.pathKey]),
    });
    const graph = createElkLayoutGraph(scene);
    const outerNode = graph.children?.find((node) => node.id === graphGroupElementId(outer!.pathKey));
    const innerNode = outerNode?.children?.find((node) => node.id === graphGroupElementId(inner!.pathKey));

    assert.ok(outerNode);
    assert.ok(innerNode);
    assert.ok(innerNode.children?.some((node) => node.id === 'pass:node:2'));
    const sceneEdge = scene.edges[0]!;
    assert.deepEqual(
        graph.edges?.map((edge) => [edge.sources[0], edge.targets[0]]),
        scene.edges.map((edge) => [`${edge.id}:source`, `${edge.id}:target`]),
    );
    assert.ok(graph.children?.find((node) => node.id === 'pass:node:1')?.ports?.some((port) => port.id === `${sceneEdge.id}:source`));
    assert.ok(innerNode.children?.find((node) => node.id === 'pass:node:2')?.ports?.some((port) => port.id === `${sceneEdge.id}:target`));
    assert.equal(graph.layoutOptions?.['elk.layered.mergeEdges'], 'false');
    assert.equal(graph.layoutOptions?.['elk.layered.mergeHierarchyEdges'], 'false');
    assert.equal(graph.layoutOptions?.['elk.spacing.edgeEdge'], '10');
    assert.equal(graph.layoutOptions?.['elk.layered.spacing.edgeEdgeBetweenLayers'], '10');

    const result = await layoutGraphScene(new ELK(), scene);
    assert.ok(result.positions.has('pass:node:1'));
    assert.ok(result.positions.has('pass:node:2'));
    assert.ok(result.positions.has(graphGroupElementId(outer!.pathKey)));
    assert.ok(result.positions.has(graphGroupElementId(inner!.pathKey)));
    assert.ok(result.routes.has(sceneEdge.id));
});

test('keeps parallel resource dependencies as independent spaced ELK edges and ports', async () => {
    const scene = createGraphScene(createLegacyDebugViewModel(createParallelCapture()), {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    assert.equal(scene.edges.filter((edge) => edge.underlyingDependencyCount > 0).length, 2);
    assert.deepEqual(new Set(scene.edges.filter((edge) => edge.underlyingDependencyCount > 0).map((edge) => `${edge.from}->${edge.to}`)), new Set(['pass:node:1->pass:node:2']));

    const graph = createElkLayoutGraph(scene);
    assert.equal(graph.edges?.length, 4);
    assert.equal(graph.children?.find((node) => node.id === 'pass:node:1')?.ports?.length, 4);
    assert.equal(graph.children?.find((node) => node.id === 'pass:node:2')?.ports?.length, 2);
    assert.equal(graph.layoutOptions?.['elk.layered.mergeEdges'], 'false');
    assert.equal(graph.layoutOptions?.['elk.layered.mergeHierarchyEdges'], 'false');

    const result = await layoutGraphScene(new ELK(), scene);
    const routes = scene.edges.map((edge) => result.routes.get(edge.id));
    assert.ok(routes.every((route) => route !== undefined));
    assert.notDeepEqual(routes[0], routes[1]);
});

test('accumulates compound offsets into ELK route coordinates', async () => {
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    const edgeId = scene.edges[0]!.id;
    const elk = {
        layout: async () => ({
            id: 'root',
            edges: [{
                id: edgeId,
                sources: ['pass:node:1'],
                targets: ['pass:node:2'],
                container: 'container',
                sections: [{
                    id: 'section',
                    startPoint: { x: 10, y: 20 },
                    bendPoints: [{ x: 30, y: 20 }],
                    endPoint: { x: 30, y: 40 },
                }],
            }],
            children: [{
                id: 'container',
                x: 100,
                y: 200,
                width: 300,
                height: 200,
            }],
        }),
    } as unknown as Parameters<typeof layoutGraphScene>[0];

    const result = await layoutGraphScene(elk, scene);
    assert.deepEqual(result.routes.get(edgeId), {
        startPoint: { x: 110, y: 220 },
        bendPoints: [{ x: 130, y: 220 }],
        endPoint: { x: 130, y: 240 },
    });
});

test('resolves real ELK routes inside nested expanded groups from their container coordinates', async () => {
    const snapshot = createLegacyDebugViewModel(createNestedInternalCapture());
    const [outer, inner] = snapshot.debugGroups;
    const scene = createGraphScene(snapshot, {

        groupsEnabled: true,
        expandedGroupPaths: new Set([outer!.pathKey, inner!.pathKey]),
    });
    const internalEdge = scene.edges.find((edge) => edge.from === 'pass:node:2' && edge.to === 'pass:node:3');
    assert.ok(internalEdge);

    const result = await layoutGraphScene(new ELK(), scene);
    const source = result.positions.get(internalEdge.from);
    const target = result.positions.get(internalEdge.to);
    const route = result.routes.get(internalEdge.id);
    assert.ok(source);
    assert.ok(target);
    assert.ok(route);
    assert.ok(route.startPoint.x > source.x);
    assert.ok(route.endPoint.x < target.x);
});

test('keys layout by topology and node geometry and applies the semantic zoom threshold', () => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const passes = createGraphScene(snapshot, {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    const resources = createGraphScene(snapshot, {
        groupsEnabled: true, expandedGroupPaths: new Set(),
    });

    const resizedPasses = {
        ...passes,
        nodes: passes.nodes.map((node) => node.id === 'pass:node:1' ? { ...node, label: `${node.label}\nmore` } : node),
    };
    assert.notEqual(graphLayoutGeometryKey(passes), graphLayoutGeometryKey(resources));
    assert.notEqual(graphLayoutGeometryKey(passes), graphLayoutGeometryKey(resizedPasses));
    assert.equal(graphEdgeDisplayLabel(passes.edges[0]!), '');
    assert.ok(resources.edges.every((edge) => !('label' in edge)));
    assert.equal(graphEdgeDisplayLabel(resources.edges[0]!), '');
    assert.equal(isOverviewGraphScale(0.5), true);
    assert.equal(isOverviewGraphScale(1), false);
});

test('initializes Cytoscape with tuned wheel zoom sensitivity', async (context) => {
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    let coreOptions: CytoscapeOptions | undefined;
    const harness = createRendererHarness({
        onCreateCore: (options) => { coreOptions = options; },
    });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());

    renderer.render(graphRequest(scene));
    await waitFor(() => harness.core !== undefined);
    assert.equal(coreOptions?.wheelSensitivity, 1.3);
});

test('uses one strong hover style for direct and associated elements without changing node geometry', () => {
    const styles = createGraphStyles();
    const nodeHover = styles.find((entry) => entry.selector === 'node.semantic-hover');
    const edgeHover = styles.find((entry) => entry.selector === 'edge.semantic-hover');

    assert.ok(nodeHover && 'style' in nodeHover);
    assert.equal(Object.hasOwn(nodeHover.style, 'width'), false);
    assert.ok(edgeHover && 'style' in edgeHover);
    assert.equal(Object.hasOwn(edgeHover.style, 'width'), true);
    assert.ok('width' in edgeHover.style && 'line-opacity' in edgeHover.style);
    assert.equal(edgeHover.style.width, 2.5);
    assert.equal(edgeHover.style['line-opacity'], 1);
    assert.equal(Object.hasOwn(edgeHover.style, 'line-style'), false);
});

test('uses graphite semantic styles and keeps selected state above hover', () => {
    const styles = createGraphStyles();
    const ordering = styles.find((entry) => entry.selector === 'edge[kind = "ordering"]');
    const external = styles.find((entry) => entry.selector === 'node[passKind = "external-submission"]');
    const hoverIndex = styles.findIndex((entry) => entry.selector === 'node.semantic-hover');
    const selectedIndex = styles.findIndex((entry) => entry.selector === 'node.semantic-selected');

    assert.ok(ordering && 'style' in ordering);
    const orderingStyle = ordering.style as unknown as Record<string, unknown>;
    assert.equal(orderingStyle['line-style'], 'dotted');
    assert.equal(orderingStyle['target-arrow-fill'], 'hollow');
    assert.ok(external && 'style' in external);
    assert.equal((external.style as unknown as Record<string, unknown>).shape, 'cut-rectangle');
    assert.ok(styles.every((entry) => !('style' in entry) || !('border-style' in entry.style) || entry.style['border-style'] !== 'double'));
    assert.ok(selectedIndex > hoverIndex);
    assert.equal(styles.some((entry) => entry.selector === ':selected'), false);
    assert.ok(styles.every((entry) => !('style' in entry) || !('underlay-opacity' in entry.style) || entry.style['underlay-opacity'] === 0));
    assert.equal(
        (styles[selectedIndex] as unknown as { readonly style: Record<string, unknown> }).style['border-color'],
        GRAPH_VISUAL_THEME.selected,
    );
});

test('uses native output and external shapes with safe labels and boundary ports', async (context) => {
    const capture = createNestedCapture();
    const base = createLegacyDebugViewModel({ ...capture, compilation: { ...capture.compilation,
        nodes: capture.compilation.nodes.map((node) => node.id === 1 ? { ...node, kind: 'external-submission' } : node),
        executionSegments: [{ index: 0, kind: 'external-submission', nodeIds: [1] }, { index: 1, kind: 'frame-graph', nodeIds: [2] }],
    }, gpuTiming: { status: 'unavailable', frameIndex: 1, reason: 'unsupported' } });
    const resource = base.resources[0]!;
    const scene = createGraphScene({ ...base, roots: [{ key: 'shape-output', reason: 'output', resource, resourceId: resource.id,
        range: { kind: 'texture', regions: [{ baseMipLevel: 0, mipLevelCount: 1, baseArrayLayer: 0, arrayLayerCount: 1, aspect: 'all' }] },
        resolution: { producerNodeIds: ['node:2'], usesInitialContents: false },
    }] }, { groupsEnabled: false, expandedGroupPaths: new Set() });
    const output = scene.nodes.find((node) => node.kind === 'root')!;
    const external = scene.nodes.find((node) => node.kind === 'pass' && node.passKind === 'external-submission')!;
    const normal = { ...scene, nodes: scene.nodes.map((node) => node === external ? { ...node, passKind: 'render' as const } : node) };
    assert.notEqual(graphLayoutGeometryKey(scene), graphLayoutGeometryKey(normal));
    assert.equal(createGraphLegend(base).find((entry) => entry.key === 'external')!.shape, 'cut-rectangle');
    const graph = createElkLayoutGraph(scene);
    for (const node of [external, output]) {
        const elkNode = graph.children!.find((entry) => entry.id === node.id)!;
        const { width, height } = nodeDimensions(node);
        assert.equal(elkNode.layoutOptions!['elk.portConstraints'], 'FIXED_POS');
        assert.ok(elkNode.ports!.every((port) => (port.x === 0 || port.x === width) && port.y === height / 2));
    }
    const layout = await layoutGraphScene(new ELK(), scene);
    for (const edge of scene.edges) {
        for (const [nodeId, point] of [[edge.from, layout.routes.get(edge.id)!.startPoint], [edge.to, layout.routes.get(edge.id)!.endPoint]] as const) {
            const node = [external, output].find((node) => node.id === nodeId);
            if (!node) continue;
            const center = layout.positions.get(nodeId)!;
            assert.ok(Math.abs(point.y - center.y) <= 1);
            assert.ok(Math.abs(Math.abs(point.x - center.x) - nodeDimensions(node).width / 2) <= 1);
        }
    }
    const harness = createRendererHarness();
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    renderer.render(graphRequest(scene, { selected: { kind: 'root', key: 'shape-output' } }));
    await waitFor(() => harness.core?.getElementById(output.id).nonempty() === true);
    assert.equal(harness.core!.getElementById(output.id).style('shape'), 'polygon');
    assert.equal(harness.core!.getElementById(external.id).style('shape'), 'cut-rectangle');
    assert.ok(harness.core!.nodes().every((node) => node.style('border-style') === 'solid'));
    assert.equal(harness.core!.getElementById(output.id).style('text-margin-x'), '-12px');
    assert.ok(GRAPH_GEOMETRY.outputLabelWidth + 16 <= nodeDimensions(output).width - GRAPH_GEOMETRY.outputTipWidth);
});

test('derives a stable compact legend from the snapshot rather than its projection', () => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    assert.deepEqual(
        createGraphLegend(snapshot).map((entry) => entry.key),
        ['render', 'declaration', 'group', 'flow'],
    );

    const orderingCapture = createNestedCapture();
    const orderingSnapshot = createLegacyDebugViewModel({
        ...orderingCapture,
        compilation: {
            ...orderingCapture.compilation,
            dependencies: orderingCapture.compilation.dependencies.map((dependency) => ({
                ...dependency,
                kind: 'ordering' as const,
            })),
        },
    });
    assert.ok(createGraphLegend(orderingSnapshot).some((entry) => entry.key === 'ordering' && entry.hollowArrow));
});

test('uses only straight and rounded ELK route styles without taxi routing', () => {
    const styles = createGraphStyles();
    const serialized = JSON.stringify(styles);
    const baseEdge = styles.find((entry) => entry.selector === 'edge');
    const roundedRoute = styles.find((entry) => entry.selector === 'edge.elk-segments');

    assert.equal(serialized.includes('taxi'), false);
    assert.ok(baseEdge && 'style' in baseEdge);
    assert.equal((baseEdge.style as Record<string, unknown>)['curve-style'], 'straight');
    assert.ok(roundedRoute && 'style' in roundedRoute);
    assert.equal((roundedRoute.style as Record<string, unknown>)['curve-style'], 'round-segments');
    assert.equal((roundedRoute.style as Record<string, unknown>)['segment-radii'], '6px');
});

test('converts ELK endpoints and bends relative to the routed endpoints', () => {
    const route: GraphEdgeRoute = {
        startPoint: { x: 20, y: 10 },
        bendPoints: [{ x: 60, y: 10 }, { x: 60, y: 70 }],
        endPoint: { x: 100, y: 70 },
    };
    const data = createCytoscapeEdgeRouteData(route, { x: 10, y: 10 }, { x: 110, y: 70 });

    assert.ok(data);
    assert.equal(data.sourceEndpoint, '10px 0px');
    assert.equal(data.targetEndpoint, '-10px 0px');
    const weights = data.segmentWeights.split(' ').map(Number);
    const distances = data.segmentDistances.split(' ').map(Number);
    const reconstructed = weights.map((weight, index) => pointFromSegment(
        route.startPoint,
        route.endPoint,
        weight,
        distances[index]!,
    ));
    assertPointsClose(reconstructed, route.bendPoints);
});

test('places expanded group labels inside the compound frame', () => {
    const styles = createGraphStyles();
    const expandedGroup = styles.find((entry) => entry.selector === 'node[kind = "group"][collapsed = 0]');

    assert.ok(expandedGroup && 'style' in expandedGroup);
    const groupStyle = expandedGroup.style as Record<string, unknown>;
    assert.equal(groupStyle['text-halign'], 'left-inside');
    assert.equal(groupStyle['text-valign'], 'top-inside');
    assert.equal(groupStyle['text-justification'], 'left');
});

test('uses the available compound width for expanded group labels', () => {
    assert.equal(expandedGroupLabelMaxWidth(176), 160);
    assert.equal(expandedGroupLabelMaxWidth(816), 800);
});

test('updates content in place while preserving positions, viewport, and ELK routes', async () => {
    const capture = createNestedCapture();
    const firstScene = createGraphScene(createLegacyDebugViewModel(capture), {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    const changedScene = createGraphScene(createLegacyDebugViewModel({
        ...capture,
        compilation: {
            ...capture.compilation,
            nodes: capture.compilation.nodes.map((node) => node.id === 2
                ? { ...node, label: 'postfx.flare' }
                : node),
        },
    }), {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    assert.equal(firstScene.topologyKey, changedScene.topologyKey);
    assert.notEqual(firstScene.contentKey, changedScene.contentKey);

    const harness = createRendererHarness();
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    renderer.render(graphRequest(firstScene));
    await waitFor(() => harness.core?.getElementById('pass:node:2').nonempty() === true);
    const core = harness.core!;
    const edge = core.getElementById(firstScene.edges[0]!.id);
    const position = { x: 321, y: 123 };
    core.getElementById('pass:node:2').position(position);
    core.pan({ x: 17, y: 29 });
    core.zoom(1.25);
    edge.addClass('elk-route elk-segments');
    edge.data('sourceEndpoint', '5px 0px');
    edge.data('targetEndpoint', '-5px 0px');
    edge.data('segmentDistances', '12 24');
    edge.data('segmentWeights', '0.25 0.75');

    const firstHoverTarget = core.getElementById('pass:node:2') as unknown as {
        emit: (event: { readonly type: string; readonly renderedPosition: { readonly x: number; readonly y: number } }) => void;
    };
    firstHoverTarget.emit({ type: 'mouseover', renderedPosition: { x: 10, y: 10 } });
    assert.equal(harness.createdElements[1]!.hidden, false);

    renderer.render(graphRequest(changedScene));
    await waitFor(() => core.getElementById('pass:node:2').data('detailLabel') === changedScene.nodes.find((node) => node.id === 'pass:node:2')?.label);
    assert.equal(harness.createdElements[1]!.hidden, true);

    assert.deepEqual(core.getElementById('pass:node:2').position(), position);
    assert.deepEqual(core.pan(), { x: 17, y: 29 });
    assert.equal(core.zoom(), 1.25);
    assert.equal(edge.hasClass('elk-route'), true);
    assert.equal(edge.hasClass('elk-segments'), true);
    assert.equal(edge.data('sourceEndpoint'), '5px 0px');
    assert.equal(edge.data('targetEndpoint'), '-5px 0px');
    assert.equal(edge.data('segmentDistances'), '12 24');
    assert.equal(edge.data('segmentWeights'), '0.25 0.75');
    const hoverTarget = core.getElementById('pass:node:2') as unknown as {
        emit: (event: { readonly type: string; readonly renderedPosition: { readonly x: number; readonly y: number } }) => void;
    };
    hoverTarget.emit({
        type: 'mouseover',
        renderedPosition: { x: 10, y: 10 },
    });
    assert.equal(
        harness.createdElements[1]!.textContent,
        changedScene.nodes.find((node) => node.id === 'pass:node:2')!.title,
    );

    renderer.render(graphRequest(changedScene, { hovered: { kind: 'node', id: 'node:2' } }));
    assert.equal(core.getElementById('pass:node:2').hasClass('semantic-hover'), true);
    let cleared = false;
    renderer.render({ ...graphRequest(changedScene), onHover: (selection) => { cleared = selection === undefined; } });
    harness.createdElements[0]!.dispatchEvent({ type: 'pointerleave' } as Event);
    assert.equal(harness.createdElements[1]!.hidden, true);
    assert.equal(cleared, true);
    renderer.destroy();
});

test('cursor feedback prioritizes panning and recovers on release, leaving, and cancellation', async (context) => {
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), { groupsEnabled: true, expandedGroupPaths: new Set() });
    const harness = createRendererHarness();
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    renderer.render(graphRequest(scene));
    await waitFor(() => !!harness.core?.nodes().length);
    const core = harness.core!;
    const canvas = harness.createdElements[0]!;
    const node = core.nodes().first();
    assert.ok(core.nodes().every(element => {
        const node = element as cytoscape.NodeSingular;
        return node.pannable() && !node.grabbable();
    }));
    assert.equal(canvas.style.cursor, 'grab');
    const hoverTarget = node as unknown as { emit(event: { type: string; renderedPosition: { x: number; y: number } }): void };
    hoverTarget.emit({ type: 'mouseover', renderedPosition: { x: 10, y: 10 } });
    assert.equal(canvas.style.cursor, 'pointer');
    core.emit('dragpan');
    assert.equal(canvas.style.cursor, 'grabbing');
    assert.equal(harness.createdElements[1]!.hidden, true);
    hoverTarget.emit({ type: 'mouseover', renderedPosition: { x: 20, y: 20 } });
    assert.equal(canvas.style.cursor, 'grabbing');
    assert.equal(harness.createdElements[1]!.hidden, true);
    node.emit('tapend');
    assert.equal(canvas.style.cursor, 'pointer');
    canvas.dispatchEvent({ type: 'pointerleave' } as Event);
    assert.equal(canvas.style.cursor, 'grab');
    core.emit('dragpan');
    canvas.dispatchEvent({ type: 'pointercancel' } as Event);
    assert.equal(canvas.style.cursor, 'grab');
    core.emit('dragpan');
    core.emit('tapend');
    assert.equal(canvas.style.cursor, 'grab');
});

test('separates direct hover, resource associations, and single selection without moving the viewport', async (context) => {
    const base = createLegacyDebugViewModel(createNestedCapture());
    const resource = base.resources[0]!;
    const snapshot = { ...base, roots: [{ key: 'output', reason: 'output' as const, resourceId: resource.id, resource,
        resolution: { producerNodeIds: [base.nodes[0]!.id], usesInitialContents: true } }] };
    const scene = createGraphScene(snapshot, { groupsEnabled: true, expandedGroupPaths: new Set() });
    const harness = createRendererHarness();
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    renderer.render(graphRequest(scene));
    await waitFor(() => harness.core?.getElementById('root:output').nonempty() === true);
    const core = harness.core!;
    core.pan({ x: -2300, y: -1700 });
    core.zoom(1.25);
    const selected = scene.interaction.selectionByElementId.get(scene.edges[0]!.id)!;
    const selectedIds = [...scene.interaction.resourceElementIdsByResourceId.get(scene.edges[0]!.resourceId)!].sort();
    const ids = (selector: string) => core.elements(selector).map((element) => element.id()).sort();
    for (const [id, hovered] of scene.interaction.selectionByElementId) {
        renderer.render(graphRequest(scene, { selected, hovered }));
        assert.deepEqual(ids('.semantic-hover'), hovered.kind === 'resource'
            ? [...scene.interaction.resourceElementIdsByResourceId.get(hovered.id)!].sort() : [id]);
        assert.deepEqual(ids('.semantic-selected'), selectedIds);
        assert.equal(core.getElementById(scene.edges[0]!.id).style('width'), '3px');
    }
    renderer.render(graphRequest(scene, { selected: { kind: 'resource', id: resource.id } }));
    assert.deepEqual(ids('.semantic-selected'), [...scene.interaction.resourceElementIdsByResourceId.get(resource.id)!].sort());
    assert.deepEqual(ids('.semantic-hover'), []);
    assert.deepEqual(core.pan(), { x: -2300, y: -1700 });
    assert.equal(core.zoom(), 1.25);
    const renderHover = (hovered: Selection | undefined) => renderer.render({
        ...graphRequest(scene, { selected, hovered }), onHover: renderHover,
    });
    const hoverTarget = core.getElementById(scene.edges[0]!.id) as unknown as {
        emit: (event: { type: string; renderedPosition: { x: number; y: number } }) => void;
    };
    renderHover(undefined);
    hoverTarget.emit({ type: 'mouseover', renderedPosition: { x: 10, y: 10 } });
    assert.equal(harness.createdElements[1]!.hidden, false);
    assert.ok(ids('.semantic-hover').length > 1);
    harness.createdElements[0]!.dispatchEvent({ type: 'pointerleave' } as Event);
    assert.equal(harness.createdElements[1]!.hidden, true);
    assert.deepEqual(ids('.semantic-hover'), []);
    assert.deepEqual(ids('.semantic-selected'), selectedIds);
    hoverTarget.emit({ type: 'mouseover', renderedPosition: { x: 10, y: 10 } });
    renderHover(undefined); // A replacement capture may have identical scene content.
    assert.equal(harness.createdElements[1]!.hidden, true);
    assert.deepEqual(ids('.semantic-hover'), []);
});

test('renders bent ELK routes as rounded segments and falls back to straight edges', async (context) => {
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    const edgeId = scene.edges[0]!.id;
    const layouts: GraphLayoutResult[] = [
        testLayout(scene, 10, {
            startPoint: { x: 20, y: 10 },
            bendPoints: [{ x: 40, y: 10 }, { x: 40, y: 50 }],
            endPoint: { x: 60, y: 50 },
        }),
        testLayout(scene, 20, {
            startPoint: { x: 30, y: 20 },
            bendPoints: [],
            endPoint: { x: 70, y: 60 },
        }),
        testLayout(scene, 30, {
            startPoint: { x: Number.NaN, y: 30 },
            bendPoints: [{ x: 50, y: 30 }],
            endPoint: { x: 80, y: 70 },
        }),
    ];
    let layoutIndex = 0;
    const harness = createRendererHarness({
        layoutScene: async () => layouts[layoutIndex++]!,
    });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    renderer.render(graphRequest(scene));
    await waitFor(() => harness.core?.getElementById(edgeId).hasClass('elk-segments') === true);
    const edge = harness.core!.getElementById(edgeId);
    assert.equal(edge.hasClass('elk-route'), true);
    assert.equal(edge.data('sourceEndpoint'), '10px 0px');
    assert.equal(edge.style('source-endpoint'), '10px 0px');
    assert.equal(edge.style('edge-distances'), 'endpoints');
    assert.equal(edge.style('curve-style'), 'round-segments');
    assert.equal(edge.style('segment-radii'), '6');

    renderer.relayout();
    await waitFor(() => edge.hasClass('elk-route') && !edge.hasClass('elk-segments'));
    assert.equal(edge.style('curve-style'), 'straight');

    renderer.relayout();
    await waitFor(() => layoutIndex === 3);
    assert.equal(edge.hasClass('elk-route'), false);
    assert.equal(edge.hasClass('elk-segments'), false);
    assert.equal(edge.style('curve-style'), 'straight');
    assert.equal(edge.data('sourceEndpoint'), undefined);
});

test('keeps selection and group double-click interaction on the read-only graph', async (context) => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const group = snapshot.debugGroups[0]!;
    const scene = createGraphScene(snapshot, {
         groupsEnabled: true, expandedGroupPaths: new Set(),
    });
    const selected: Selection[] = [];
    let toggledPath: string | undefined;
    const harness = createRendererHarness();
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    renderer.render({
        ...graphRequest(scene),
        onSelect: (selection) => selected.push(selection),
        onToggleGroup: (pathKey) => { toggledPath = pathKey; },
    });
    const groupId = graphGroupElementId(group.pathKey);
    await waitFor(() => harness.core?.getElementById(groupId).nonempty() === true);
    const groupNode = harness.core!.getElementById(groupId);
    groupNode.emit('tap');
    groupNode.emit('tap');

    assert.deepEqual(selected, []);
    assert.equal(toggledPath, group.pathKey);
    assert.equal(groupNode.grabbable(), false);
    groupNode.emit('tap');
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(selected, [{ kind: 'group', pathKey: group.pathKey }]);
    renderer.render(graphRequest(scene, {
        selected: { kind: 'group', pathKey: group.pathKey },
        hovered: { kind: 'group', pathKey: group.pathKey },
    }));
    assert.equal(groupNode.hasClass('semantic-selected'), true);
    assert.equal(groupNode.hasClass('semantic-hover'), true);
    assert.equal(groupNode.selected(), false);
    assert.equal(groupNode.style('border-color'), 'rgb(122,162,247)');
    groupNode.emit('tap');
    let staleSelection = false;
    renderer.render({ ...graphRequest({ ...scene }), onSelect: () => { staleSelection = true; } });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(staleSelection, false);
    groupNode.emit('tap');
    renderer.destroy();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(staleSelection, false);
});

test('cancelReveal cancels a delayed group selection and clears hover before the graph is left', async (context) => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const group = snapshot.debugGroups[0]!;
    const scene = createGraphScene(snapshot, { groupsEnabled: true, expandedGroupPaths: new Set() });
    const selected: Selection[] = [];
    const toggled: string[] = [];
    let hovered: Selection | undefined;
    const harness = createRendererHarness();
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    renderer.render({ ...graphRequest(scene),
        onSelect: (selection) => selected.push(selection),
        onHover: (selection) => { hovered = selection; },
        onToggleGroup: (path) => toggled.push(path),
    });
    const groupId = graphGroupElementId(group.pathKey);
    await waitFor(() => harness.core?.getElementById(groupId).nonempty() === true);
    const node = harness.core!.getElementById(groupId);
    (node as unknown as { emit: (event: { type: string; renderedPosition: { x: number; y: number } }) => void })
        .emit({ type: 'mouseover', renderedPosition: { x: 10, y: 20 } });
    assert.deepEqual(hovered, { kind: 'group', pathKey: group.pathKey });
    assert.equal(harness.createdElements[1]!.hidden, false);
    node.emit('tap');
    assert.deepEqual(selected, [], 'a single group tap is delayed to distinguish double taps');
    renderer.cancelReveal();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(selected, [], 'leaving Graph or changing capture must cancel the queued selection');
    assert.equal(hovered, undefined);
    assert.equal(harness.createdElements[1]!.hidden, true);
    node.emit('tap');
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(toggled, [], 'the canceled tap cannot combine with a later tap');
    assert.deepEqual(selected, [{ kind: 'group', pathKey: group.pathKey }], 'new interactions still work after cancellation');
});

test('preserves pan and zoom made during a deferred layout, including a group anchor', async (context) => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const group = snapshot.debugGroups.find((entry) => entry.parentId === undefined)!;
    const groupId = graphGroupElementId(group.pathKey);
    const collapsed = createGraphScene(snapshot, {
        groupsEnabled: true, expandedGroupPaths: new Set(),
    });
    const expanded = createGraphScene(snapshot, {
        groupsEnabled: true, expandedGroupPaths: new Set([group.pathKey]),
    });

    for (const anchorElementId of [undefined, groupId]) {
        const pendingLayout = deferred<GraphLayoutResult>();
        let layoutStarted = false;
        const harness = createRendererHarness({
            layoutScene: async (_elk, scene) => {
                if (scene.topologyKey === expanded.topologyKey) {
                    layoutStarted = true;
                    return pendingLayout.promise;
                }
                return testLayout(scene, 10);
            },
        });
        const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
        context.after(() => renderer.destroy());
        renderer.render(graphRequest(collapsed));
        await waitFor(() => harness.core?.getElementById(groupId).nonempty() === true);
        const core = harness.core!;
        const fits = recordTargetFits(core);
        core.zoom(0.8);
        core.pan({ x: 10, y: 20 });
        renderer.render({ ...graphRequest(expanded), anchorElementId });
        await waitFor(() => layoutStarted);

        core.zoom(1.1);
        core.pan({ x: 80, y: 90 });
        const userViewport = { zoom: core.zoom(), pan: { ...core.pan() } };
        const userAnchor = { ...core.getElementById(groupId).renderedPosition() };
        pendingLayout.resolve(testLayout(expanded, 200));
        await waitFor(() => core.getElementById(groupId).data('collapsed') === 0);

        assert.equal(core.zoom(), userViewport.zoom, 'layout must retain the latest user zoom');
        if (anchorElementId) {
            assertPointsClose([core.getElementById(groupId).renderedPosition()], [userAnchor]);
        } else {
            assert.deepEqual(core.pan(), userViewport.pan, 'layout must retain the latest user pan');
        }
        assert.equal(fits.length, 0, 'ordinary group expansion does not request a fit');
    }
});

test('keeps target fit pending until the latest layout is applied', async () => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const passes = createGraphScene(snapshot, {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    const resources = createGraphScene(snapshot, {
        groupsEnabled: true, expandedGroupPaths: new Set(),
    });
    const resourceLayout = deferred<GraphLayoutResult>();
    let resourceLayoutStarted = false;
    const harness = createRendererHarness({
        layoutScene: async (_elk, scene) => {
            if (scene.topologyKey === resources.topologyKey) {
                resourceLayoutStarted = true;
                return resourceLayout.promise;
            }
            return testLayout(scene, 10);
        },
    });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    renderer.render(graphRequest(passes));
    await waitFor(() => harness.core?.getElementById('pass:node:1').nonempty() === true);
    const core = harness.core!;
    const originalFit = core.fit.bind(core);
    let fitCount = 0;
    core.fit = ((...args: unknown[]) => {
        fitCount++;
        return originalFit(...args as [cytoscape.CollectionArgument | undefined, number | undefined]);
    }) as typeof core.fit;

    renderer.render({ ...graphRequest(resources), fit: true });
    await waitFor(() => resourceLayoutStarted);
    renderer.fit();
    assert.equal(fitCount, 1);
    resourceLayout.resolve(testLayout(resources, 100));
    await waitFor(() => core.getElementById(resources.nodes.find((node) => node.kind === 'group')!.id).nonempty() === true);
    assert.equal(fitCount, 2);
    renderer.destroy();
});

test('does not transfer a pending fit to a superseding scene that did not request it', async () => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const passes = createGraphScene(snapshot, {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    const resources = createGraphScene(snapshot, {
        groupsEnabled: true, expandedGroupPaths: new Set(),
    });
    const resourceLayout = deferred<GraphLayoutResult>();
    let resourceLayoutStarted = false;
    const harness = createRendererHarness({
        layoutScene: async (_elk, scene) => {
            if (scene.topologyKey === resources.topologyKey) {
                resourceLayoutStarted = true;
                return resourceLayout.promise;
            }
            return testLayout(scene, 10);
        },
    });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    renderer.render(graphRequest(passes));
    await waitFor(() => harness.core?.getElementById('pass:node:1').nonempty() === true);
    const core = harness.core!;
    const originalFit = core.fit.bind(core);
    let fitCount = 0;
    core.fit = ((...args: unknown[]) => {
        fitCount++;
        return originalFit(...args as [cytoscape.CollectionArgument | undefined, number | undefined]);
    }) as typeof core.fit;

    renderer.render({ ...graphRequest(resources), fit: true });
    await waitFor(() => resourceLayoutStarted);
    renderer.render(graphRequest(passes));
    resourceLayout.resolve(testLayout(resources, 100));
    await nextTurn();
    await nextTurn();

    assert.equal(fitCount, 0);
    assert.equal(core.getElementById('pass:node:1').nonempty(), true);
    renderer.destroy();
});

test('explicit reveal fits the selection-to-scene mapping while ordinary selection preserves the viewport', async (context) => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const scene = createGraphScene(snapshot, {
        groupsEnabled: true, expandedGroupPaths: new Set(snapshot.debugGroups.map((group) => group.pathKey)),
    });
    const harness = createRendererHarness();
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    renderer.render({ ...graphRequest(scene), captureRevision: 1 });
    await waitFor(() => harness.core?.getElementById('pass:node:2').nonempty() === true);
    await nextTurn();
    const core = harness.core!;
    const fits = recordTargetFits(core);
    const selections: Selection[] = [
        { kind: 'node', id: 'node:2' },
        { kind: 'resource', id: 'resource:1' },
        { kind: 'group', pathKey: snapshot.debugGroups[1]!.pathKey },
        { kind: 'root', key: snapshot.roots[0]!.key },
    ];
    for (const [index, selected] of selections.entries()) {
        const previousViewport = { pan: { ...core.pan() }, zoom: core.zoom() };
        renderer.render({ ...graphRequest(scene, { selected }), captureRevision: 1 });
        await nextTurn();
        assert.equal(fits.length, index, 'ordinary selection does not request a fit');
        assert.deepEqual({ pan: core.pan(), zoom: core.zoom() }, previousViewport);

        renderer.render({ ...graphRequest(scene, { selected }), captureRevision: 1, reveal: { selection: selected, revision: index + 1 } });
        await waitFor(() => fits.length === index + 1);
        const key = selectionKey(selected);
        assert.deepEqual([...fits[index]!.ids].sort(), [...scene.interaction.primaryElementIdsBySelection.get(key)!].sort());
        assert.ok(core.zoom() <= 1.2, 'reveal caps zoom for small targets');
    }
});

test('only the latest reveal is applied after its layout becomes current', async (context) => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const firstScene = createGraphScene(snapshot, { groupsEnabled: false, expandedGroupPaths: new Set() });
    const latestScene = createGraphScene(snapshot, { groupsEnabled: true, expandedGroupPaths: new Set() });
    const layouts: Array<{ scene: typeof firstScene; result: Deferred<GraphLayoutResult> }> = [];
    const harness = createRendererHarness({ layoutScene: async (_elk, scene) => {
        const result = deferred<GraphLayoutResult>();
        layouts.push({ scene, result });
        return result.promise;
    } });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    const firstSelection: Selection = { kind: 'node', id: 'node:2' };
    renderer.render({ ...graphRequest(firstScene, { selected: firstSelection }), captureRevision: 1, reveal: { selection: firstSelection, revision: 1 } });
    await waitFor(() => layouts.length === 1);
    const fits = recordTargetFits(harness.core!);
    const latestSelection: Selection = { kind: 'group', pathKey: snapshot.debugGroups[0]!.pathKey };
    renderer.render({ ...graphRequest(latestScene, { selected: latestSelection }), captureRevision: 1, reveal: { selection: latestSelection, revision: 2 } });
    assert.equal(fits.length, 0);
    layouts[0]!.result.resolve(testLayout(firstScene, 10));
    await waitFor(() => layouts.length === 2);
    assert.equal(fits.length, 0, 'a superseded layout must never fit');
    assert.equal(harness.core!.nodes().length, 0, 'the stale scene is not applied');
    const latestLayout = testLayout(latestScene, 200);
    layouts[1]!.result.resolve(latestLayout);
    await waitFor(() => fits.length === 1);
    const target = graphGroupElementId(latestSelection.pathKey);
    assert.deepEqual(fits[0]!.ids, [target]);
    assert.deepEqual(fits[0]!.positions, [latestLayout.positions.get(target)]);
    assert.deepEqual(harness.core!.nodes().map((node) => node.id()).sort(), latestScene.nodes.map((node) => node.id).sort());
});

test('a newer capture cancels pending reveal even when content key and selected object are unchanged', async (context) => {
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), { groupsEnabled: false, expandedGroupPaths: new Set() });
    const layout = deferred<GraphLayoutResult>();
    let started = false;
    const harness = createRendererHarness({ layoutScene: async () => { started = true; return layout.promise; } });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    const selected: Selection = { kind: 'node', id: 'node:2' };
    renderer.render({ ...graphRequest(scene, { selected }), captureRevision: 1, reveal: { selection: selected, revision: 1 } });
    await waitFor(() => started);
    const fits = recordTargetFits(harness.core!);
    renderer.render({ ...graphRequest(scene, { selected }), captureRevision: 2 });
    layout.resolve(testLayout(scene, 50));
    await waitFor(() => harness.core!.getElementById('pass:node:2').nonempty());
    await nextTurn();
    assert.equal(fits.length, 0);
    assert.equal(harness.core!.getElementById('pass:node:2').hasClass('semantic-selected'), true);
});

test('cancelReveal prevents an in-flight layout from fitting after navigation is canceled', async (context) => {
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), { groupsEnabled: false, expandedGroupPaths: new Set() });
    const layout = deferred<GraphLayoutResult>();
    let started = false;
    const harness = createRendererHarness({ layoutScene: async () => { started = true; return layout.promise; } });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    const selected: Selection = { kind: 'node', id: 'node:2' };
    renderer.render({ ...graphRequest(scene, { selected }), captureRevision: 1, reveal: { selection: selected, revision: 1 } });
    await waitFor(() => started);
    const core = harness.core!;
    const fits = recordTargetFits(core);
    renderer.cancelReveal();
    layout.resolve(testLayout(scene, 50));
    await waitFor(() => core.getElementById('pass:node:2').nonempty());
    await nextTurn();
    assert.equal(fits.length, 0);
});

test('keeps the Cytoscape core intact after layout failure and retries successfully', async () => {
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    let attempts = 0;
    const harness = createRendererHarness({
        layoutScene: async (_elk, nextScene) => {
            if (attempts++ === 0) throw new Error('layout unavailable');
            return testLayout(nextScene, 50);
        },
    });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    renderer.render(graphRequest(scene));
    await waitFor(() => harness.createdElements[2]!.dataset.state === 'error');
    const core = harness.core!;
    assert.equal(harness.createdElements[3]!.textContent, 'Failed to render graph: layout unavailable');
    assert.equal(harness.createdElements[4]!.hidden, false);

    harness.createdElements[4]!.click();
    await waitFor(() => core.getElementById('pass:node:1').nonempty() === true);
    assert.equal(harness.core, core);
    assert.equal(harness.createdElements[2]!.hidden, true);
    renderer.destroy();
});

test('resizes with the host observer and disconnects it on destroy', async () => {
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    let onResize: (() => void) | undefined;
    let disconnectCount = 0;
    const harness = createRendererHarness({
        observeResize: (_element, callback) => {
            onResize = callback;
            return { disconnect: () => disconnectCount++ };
        },
    });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    renderer.render(graphRequest(scene));
    await waitFor(() => harness.core?.getElementById('pass:node:1').nonempty() === true);
    const core = harness.core!;
    const originalResize = core.resize.bind(core);
    let resizeCount = 0;
    core.resize = (() => {
        resizeCount++;
        return originalResize();
    }) as typeof core.resize;

    onResize?.();
    assert.equal(resizeCount, 1);
    renderer.destroy();
    assert.equal(disconnectCount, 1);
});

test('shows an empty state without loading the graph runtime', async () => {
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    let loadCount = 0;
    const harness = createRendererHarness({ onLoadRuntime: () => loadCount++ });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    renderer.render({
        ...graphRequest(scene),
        scene: { ...scene, nodes: [], edges: [], topologyKey: 'empty', contentKey: 'empty' },
    });
    await waitFor(() => harness.createdElements[2]!.dataset.state === 'empty');
    assert.equal(loadCount, 0);
    renderer.destroy();
});

test('applies only the latest request while runtime loading and does not initialize after destroy', async () => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const passes = createGraphScene(snapshot, {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    const resources = createGraphScene(snapshot, {
        groupsEnabled: true, expandedGroupPaths: new Set(),
    });
    const runtime = deferred<RendererRuntime>();
    const harness = createRendererHarness({ runtime: runtime.promise });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    renderer.render(graphRequest(passes));
    renderer.render(graphRequest(resources));
    runtime.resolve(createHeadlessRuntime((core) => harness.setCore(core)));
    await waitFor(() => harness.core?.getElementById(resources.nodes.find((node) => node.kind === 'group')!.id).nonempty() === true);
    assert.equal(harness.core!.getElementById(graphGroupElementId('unused')).empty(), true);
    assert.equal(harness.core!.nodes().length, resources.nodes.length);
    renderer.destroy();

    const destroyedRuntime = deferred<RendererRuntime>();
    let createCount = 0;
    const destroyedHarness = createRendererHarness({
        runtime: destroyedRuntime.promise,
        onCreateCore: () => createCount++,
    });
    const destroyedRenderer = new CytoscapeGraphRenderer(destroyedHarness.host, destroyedHarness.environment);
    destroyedRenderer.render(graphRequest(passes));
    destroyedRenderer.destroy();
    destroyedRuntime.resolve(createHeadlessRuntime(() => createCount++));
    await nextTurn();
    assert.equal(createCount, 0);
    assert.equal(destroyedHarness.hostChildren.length, 0);
});

test('discards stale layout results and rebuilds interaction for the latest scene', async () => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const passes = createGraphScene(snapshot, {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    const resources = createGraphScene(snapshot, {
        groupsEnabled: true, expandedGroupPaths: new Set(),
    });
    const layouts: Array<{ scene: typeof passes; result: Deferred<GraphLayoutResult> }> = [];
    const harness = createRendererHarness({
        layoutScene: async (_elk, scene) => {
            const result = deferred<GraphLayoutResult>();
            layouts.push({ scene, result });
            return result.promise;
        },
    });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    renderer.render(graphRequest(passes));
    await waitFor(() => layouts.length === 1);
    renderer.render(graphRequest(resources, { hovered: { kind: 'resource', id: 'resource:1' } }));
    await nextTurn();
    assert.equal(layouts.length, 1);
    layouts[0]!.result.resolve(testLayout(passes, 10));
    await waitFor(() => layouts.length === 2);
    layouts[1]!.result.resolve(testLayout(resources, 200));
    await waitFor(() => harness.core?.getElementById('resource:resource:1').hasClass('semantic-hover') === true);
    await nextTurn();
    assert.equal(harness.core!.getElementById(resources.nodes.find((node) => node.kind === 'group')!.id).nonempty(), true);
    assert.equal(harness.core!.getElementById('pass:node:1').position('x'), 200);
    renderer.destroy();
});

test('ordering visibility reuses a pending layout and preserves the initial viewport fit', async context => {
    const capture = createNestedCapture();
    const model = createLegacyDebugViewModel({ ...capture, compilation: { ...capture.compilation,
        dependencies: capture.compilation.dependencies.map(edge => ({ ...edge, kind: 'ordering' as const })),
    } });
    const options = { groupsEnabled: false, expandedGroupPaths: new Set<string>(), showResourceDeclarations: false };
    const shown = createGraphScene(model, options);
    const hidden = createGraphScene(model, { ...options, showOrderingDependencies: false });
    const pending = deferred<GraphLayoutResult>();
    let layouts = 0;
    const harness = createRendererHarness({ layoutScene: async () => { layouts++; return pending.promise; } });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    renderer.render({ ...graphRequest(shown), fit: true, captureRevision: 1 });
    await waitFor(() => layouts === 1);
    const core = harness.core!;
    const fits = recordTargetFits(core);
    renderer.render({ ...graphRequest(hidden), captureRevision: 1 });
    pending.resolve(testLayout(shown, 30));
    await waitFor(() => core.edges().length === 1);
    assert.equal(layouts, 1);
    assert.equal(fits.length, 1);
    assert.equal(core.edges()[0].visible(), false);
    renderer.render({ ...graphRequest(shown), captureRevision: 1 });
    await waitFor(() => core.edges()[0].visible());
    assert.equal(layouts, 1);
    assert.equal(fits.length, 1);
});

test('coalesces interaction updates without restarting the same in-flight layout', async () => {
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    const pendingLayout = deferred<GraphLayoutResult>();
    let layoutCount = 0;
    const harness = createRendererHarness({
        layoutScene: async () => {
            layoutCount++;
            return pendingLayout.promise;
        },
    });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    renderer.render(graphRequest(scene));
    await waitFor(() => layoutCount === 1);
    renderer.render(graphRequest(scene, { hovered: { kind: 'node', id: 'node:2' } }));
    await nextTurn();
    assert.equal(layoutCount, 1);

    pendingLayout.resolve(testLayout(scene, 30));
    await waitFor(() => harness.core?.getElementById('pass:node:2').hasClass('semantic-hover') === true);
    assert.equal(layoutCount, 1);
    renderer.destroy();
});

test('does not let a superseded topology mutate the currently applied elements', async () => {
    const capture = createNestedCapture();
    const passes = createGraphScene(createLegacyDebugViewModel(capture), {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    const changedPasses = createGraphScene(createLegacyDebugViewModel({
        ...capture,
        compilation: {
            ...capture.compilation,
            nodes: capture.compilation.nodes.map((node) => node.id === 2
                ? { ...node, label: 'postfx.bloom.latest' }
                : node),
        },
    }), {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    const resources = createGraphScene(createLegacyDebugViewModel(capture), {
        groupsEnabled: true, expandedGroupPaths: new Set(),
    });
    const pendingResourceLayout = deferred<GraphLayoutResult>();
    let resourceLayoutStarted = false;
    const harness = createRendererHarness({
        layoutScene: async (_elk, scene) => {
            if (scene.topologyKey === resources.topologyKey) {
                resourceLayoutStarted = true;
                return pendingResourceLayout.promise;
            }
            return testLayout(scene, 10);
        },
    });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    renderer.render(graphRequest(passes));
    await waitFor(() => harness.core?.getElementById('pass:node:2').nonempty() === true);

    renderer.render(graphRequest(resources));
    await waitFor(() => resourceLayoutStarted);
    renderer.render(graphRequest(changedPasses));
    await nextTurn();
    assert.equal(
        harness.core!.getElementById('pass:node:2').data('detailLabel'),
        passes.nodes.find((node) => node.id === 'pass:node:2')?.label,
    );
    pendingResourceLayout.resolve(testLayout(resources, 200));
    await waitFor(() => harness.core?.getElementById('pass:node:2').data('detailLabel')
        === changedPasses.nodes.find((node) => node.id === 'pass:node:2')?.label);

    assert.equal(harness.core!.getElementById(resources.nodes.find((node) => node.kind === 'group')!.id).empty(), true);
    assert.deepEqual(
        harness.core!.nodes().map((node) => node.id()).sort(),
        changedPasses.nodes.map((node) => node.id).sort(),
    );
    renderer.destroy();
});

test('keeps nodes read-only and relayouts only for geometry, grouping, or explicit requests', async () => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const passes = createGraphScene(snapshot, {
         groupsEnabled: false, expandedGroupPaths: new Set(),
    });
    const resources = createGraphScene(snapshot, {
        groupsEnabled: true, expandedGroupPaths: new Set(),
    });
    let layoutCount = 0;
    const harness = createRendererHarness({
        layoutScene: async (_elk, scene) => testLayout(scene, ++layoutCount * 100),
    });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    renderer.render(graphRequest(passes));
    await waitFor(() => harness.core?.getElementById('pass:node:1').position('x') === 100);
    const passNode = harness.core!.getElementById('pass:node:1');
    assert.equal(passNode.grabbable(), false);

    const contentOnly = {
        ...passes,
        contentKey: `${passes.contentKey}:content-only`,
        nodes: passes.nodes.map((node) => node.id === 'pass:node:1'
            ? { ...node, label: node.label.replace(/.$/, 'x'), title: `${node.title}\nupdated` }
            : node),
    };
    renderer.render(graphRequest(contentOnly));
    await waitFor(() => passNode.data('detailLabel') === contentOnly.nodes.find((node) => node.id === 'pass:node:1')!.label);
    assert.equal(layoutCount, 1);
    assert.equal(passNode.position('x'), 100);

    const resized = {
        ...contentOnly,
        contentKey: `${contentOnly.contentKey}:resized`,
        nodes: contentOnly.nodes.map((node) => node.id === 'pass:node:1'
            ? { ...node, label: `${node.label}\nmore` }
            : node),
    };
    renderer.render(graphRequest(resized));
    await waitFor(() => passNode.position('x') === 200);
    assert.equal(layoutCount, 2);

    renderer.render(graphRequest(resources));
    await waitFor(() => harness.core?.getElementById(resources.nodes.find((node) => node.kind === 'group')!.id).nonempty() === true);
    assert.equal(harness.core!.getElementById('pass:node:1').position('x'), 300);

    renderer.render(graphRequest(passes));
    await waitFor(() => harness.core?.getElementById(resources.nodes.find((node) => node.kind === 'group')!.id).empty() === true);
    assert.equal(harness.core!.getElementById('pass:node:1').position('x'), 400);

    renderer.relayout();
    await waitFor(() => harness.core?.getElementById('pass:node:1').position('x') === 500);
    assert.equal(layoutCount, 5);
    renderer.destroy();
});

test('caches graph scenes by snapshot and semantic graph options', () => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const graphView: GraphViewState = {
        host: createFakeElement(),
        toolbar: createFakeElement(),
        groupsEnabled: true,
        expandedGroupPaths: new Set<string>(),
        fitOnNextRender: false,
    };
    const first = resolveGraphScene(graphView, snapshot);
    assert.equal(resolveGraphScene(graphView, snapshot), first);

    graphView.expandedGroupPaths.add(snapshot.debugGroups[0]!.pathKey);
    const expanded = resolveGraphScene(graphView, snapshot);
    assert.notEqual(expanded, first);
    assert.equal(resolveGraphScene(graphView, snapshot), expanded);

    graphView.groupsEnabled = false;
    const resources = resolveGraphScene(graphView, snapshot);
    assert.notEqual(resources, expanded);
    assert.notEqual(resolveGraphScene(graphView, createLegacyDebugViewModel(createNestedCapture())), resources);
});

type RendererRuntime = Awaited<ReturnType<GraphRendererEnvironment['loadRuntime']>>;
type Deferred<T> = {
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
};

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((next) => {
        resolve = next;
    });
    return { promise, resolve };
}

function createRendererHarness(options: {
    readonly runtime?: Promise<RendererRuntime>;
    readonly layoutScene?: GraphRendererEnvironment['layoutScene'];
    readonly onCreateCore?: (options: CytoscapeOptions) => void;
    readonly onLoadRuntime?: () => void;
    readonly observeResize?: GraphRendererEnvironment['observeResize'];
} = {}): {
    readonly host: HTMLElement;
    readonly hostChildren: unknown[];
    readonly createdElements: HTMLElement[];
    readonly environment: GraphRendererEnvironment;
    readonly core?: Core;
    readonly setCore: (core: Core) => void;
} {
    const hostChildren: unknown[] = [];
    const host = createFakeElement(hostChildren);
    const createdElements: HTMLElement[] = [];
    let core: Core | undefined;
    const setCore = (next: Core) => {
        core = next;
    };
    const runtime = options.runtime ?? Promise.resolve(createHeadlessRuntime((next, coreOptions) => {
        options.onCreateCore?.(coreOptions);
        setCore(next);
    }));
    return {
        host,
        hostChildren,
        createdElements,
        get core() { return core; },
        setCore,
        environment: {
            createElement: () => {
                const element = createFakeElement();
                createdElements.push(element);
                return element;
            },
            loadRuntime: () => {
                options.onLoadRuntime?.();
                return runtime;
            },
            layoutScene: options.layoutScene ?? (async (_elk, scene) => testLayout(scene, 10)),
            observeResize: options.observeResize,
        },
    };
}

function createHeadlessRuntime(onCreate: (core: Core, options: CytoscapeOptions) => void): RendererRuntime {
    return {
        createCore: (options: CytoscapeOptions) => {
            const core = cytoscape({
                ...options,
                container: undefined,
                headless: true,
                styleEnabled: true,
            });
            onCreate(core, options);
            return core;
        },
        elk: new ELK(),
    };
}

function createFakeElement(children: unknown[] = []): HTMLElement {
    const listeners = new Map<string, Array<() => void>>();
    return {
        className: '',
        textContent: '',
        hidden: false,
        style: {},
        dataset: {},
        clientWidth: 800,
        clientHeight: 600,
        offsetWidth: 0,
        offsetHeight: 0,
        append: (...next: unknown[]) => {
            children.push(...next);
        },
        replaceChildren: (...next: unknown[]) => {
            children.splice(0, children.length, ...next);
        },
        setAttribute: () => undefined,
        addEventListener: (type: string, listener: () => void) => {
            const callbacks = listeners.get(type) ?? [];
            callbacks.push(listener);
            listeners.set(type, callbacks);
        },
        click: () => {
            for (const listener of listeners.get('click') ?? []) listener();
        },
        dispatchEvent: (event: Event) => {
            for (const listener of listeners.get(event.type) ?? []) listener();
            return true;
        },
    } as unknown as HTMLElement;
}

function graphRequest(
    scene: ReturnType<typeof createGraphScene>,
    options: { readonly selected?: Selection; readonly hovered?: Selection } = {},
): GraphRenderRequest {
    return {
        scene,
        selected: options.selected,
        hovered: options.hovered,
        fit: false,
        onSelect: () => undefined,
        onHover: () => undefined,
        onToggleGroup: () => undefined,
    };
}

function recordTargetFits(core: Core): Array<{ ids: string[]; positions: Array<{ x: number; y: number }> }> {
    const fits: Array<{ ids: string[]; positions: Array<{ x: number; y: number }> }> = [];
    const originalFit = core.fit.bind(core);
    core.fit = ((...args: unknown[]) => {
        const targets = args[0] as cytoscape.CollectionReturnValue | undefined;
        fits.push({ ids: targets?.map((element) => element.id()) ?? [], positions: targets?.nodes().map((element) => ({ ...element.position() })) ?? [] });
        return originalFit(...args as [cytoscape.CollectionArgument | undefined, number | undefined]);
    }) as typeof core.fit;
    return fits;
}

function testLayout(
    scene: ReturnType<typeof createGraphScene>,
    offset: number,
    route?: GraphEdgeRoute,
): GraphLayoutResult {
    return {
        positions: new Map([...scene.nodes].sort((a, b) => Number(b.kind === 'pass') - Number(a.kind === 'pass')).map((node, index) => [node.id, { x: offset + index, y: offset + index }])),
        routes: route && scene.edges[0] ? new Map([[scene.edges[0].id, route]]) : new Map(),
    };
}

function pointFromSegment(
    source: { readonly x: number; readonly y: number },
    target: { readonly x: number; readonly y: number },
    weight: number,
    distance: number,
): { readonly x: number; readonly y: number } {
    const dx = target.x - source.x;
    const dy = target.y - source.y;
    const length = Math.sqrt(dx * dx + dy * dy);
    return {
        x: source.x + weight * dx + distance * -dy / length,
        y: source.y + weight * dy + distance * dx / length,
    };
}

function assertPointsClose(
    actual: readonly { readonly x: number; readonly y: number }[],
    expected: readonly { readonly x: number; readonly y: number }[],
): void {
    assert.equal(actual.length, expected.length);
    for (let index = 0; index < actual.length; index++) {
        assert.ok(Math.abs(actual[index]!.x - expected[index]!.x) < 1e-9);
        assert.ok(Math.abs(actual[index]!.y - expected[index]!.y) < 1e-9);
    }
}

async function waitFor(predicate: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 50; attempt++) {
        if (predicate()) return;
        await nextTurn();
    }
    assert.fail('Timed out waiting for renderer state.');
}

function nextTurn(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

function createNestedCapture(): LegacyFrameGraphCapture {
    return {
        compilation: {
            debugGroups: [
                { id: 1, label: 'PostFX' },
                { id: 2, parentId: 1, label: 'Bloom' },
            ],
            nodes: [
                { id: 1, kind: 'render', label: 'scene', sideEffect: false },
                { id: 2, kind: 'render', label: 'postfx.bloom', sideEffect: true, debugGroupId: 2 },
            ],
            culledNodes: [],
            resources: [{ id: 1, kind: 'texture', label: 'scene-color', origin: 'transient', usage: 0x14 }],
            accesses: [
                {
                    id: 1,
                    nodeId: 1,
                    resourceId: 1,
                    access: TextureAccess.ColorAttachmentWrite,
                    mode: 'write',
                    contents: 'overwrite',
                    producesValue: true,
                    order: 0,
                },
                {
                    id: 2,
                    nodeId: 2,
                    resourceId: 1,
                    access: TextureAccess.Sampled,
                    mode: 'read',
                    producesValue: false,
                    order: 1,
                },
            ],
            dependencies: [{ fromNodeId: 1, toNodeId: 2, resourceId: 1, kind: 'value' }],
            roots: [{ reason: 'side-effect', nodeId: 2 }],
            allocations: [],
            executionSegments: [{ index: 0, kind: 'frame-graph', nodeIds: [1, 2] }],
        },
        gpuTiming: { status: 'unavailable', frameIndex: 1, reason: 'unsupported' },
        resourcePool: {
            acquireCount: 1,
            reuseCount: 0,
            createdCount: 1,
            retainedCount: 1,
            estimatedRetainedBytes: 64,
        },
    };
}

function createNestedInternalCapture(): LegacyFrameGraphCapture {
    const capture = createNestedCapture();
    return {
        ...capture,
        compilation: {
            ...capture.compilation,
            nodes: [
                ...capture.compilation.nodes,
                { id: 3, kind: 'render', label: 'postfx.composite', sideEffect: true, debugGroupId: 2 },
            ],
            accesses: [
                ...capture.compilation.accesses,
                {
                    id: 3,
                    nodeId: 3,
                    resourceId: 1,
                    access: TextureAccess.Sampled,
                    mode: 'read',
                    producesValue: false,
                    order: 2,
                },
            ],
            dependencies: [
                ...capture.compilation.dependencies,
                { fromNodeId: 2, toNodeId: 3, resourceId: 1, kind: 'value' },
            ],
            roots: [...capture.compilation.roots, { reason: 'side-effect', nodeId: 3 }],
            executionSegments: [{ index: 0, kind: 'frame-graph', nodeIds: [1, 2, 3] }],
        },
    };
}

function createParallelCapture(): LegacyFrameGraphCapture {
    const capture = createNestedCapture();
    return {
        ...capture,
        compilation: {
            ...capture.compilation,
            resources: [
                ...capture.compilation.resources,
                { id: 2, kind: 'texture', label: 'bloom-color', origin: 'transient', usage: 0x14 },
            ],
            accesses: [
                ...capture.compilation.accesses,
                {
                    id: 3,
                    nodeId: 1,
                    resourceId: 2,
                    access: TextureAccess.ColorAttachmentWrite,
                    mode: 'write',
                    contents: 'overwrite',
                    producesValue: true,
                    order: 0,
                },
                {
                    id: 4,
                    nodeId: 2,
                    resourceId: 2,
                    access: TextureAccess.Sampled,
                    mode: 'read',
                    producesValue: false,
                    order: 1,
                },
            ],
            dependencies: [
                ...capture.compilation.dependencies,
                { fromNodeId: 1, toNodeId: 2, resourceId: 2, kind: 'value' },
            ],
        },
    };
}


test('theme restyling preserves core, selection, positions and viewport without layout; typography lays out once', async () => {
    let layouts = 0;
    const harness = createRendererHarness({ layoutScene: async (_elk, scene) => { layouts++; return testLayout(scene, 10); } });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), { groupsEnabled: true, expandedGroupPaths: new Set() });
    const selected = scene.interaction.selectionByElementId.get(scene.nodes.find(node => node.kind === 'pass')!.id)!
    renderer.render(graphRequest(scene, { selected }));
    await waitFor(() => harness.core?.nodes().length === scene.nodes.length);
    const core = harness.core!;
    core.zoom(1.3); core.pan({ x: 42, y: 29 });
    const before = { pan: core.pan(), zoom: core.zoom(), nodes: core.nodes().map(node => [node.id(), node.position()]), selected: core.nodes('.semantic-selected').map(node => node.id()) };
    const light = createGraphVisualTheme(key => defaultThemeValue(key, lightVariables));
    renderer.setTheme(light);
    assert.equal(harness.core, core);
    assert.equal(layouts, 1);
    assert.deepEqual({ pan: core.pan(), zoom: core.zoom(), nodes: core.nodes().map(node => [node.id(), node.position()]), selected: core.nodes('.semantic-selected').map(node => node.id()) }, before);
    assert.equal(core.nodes()[0]!.style('color'), 'rgb(52,59,88)');
    renderer.setTheme({ ...light, fontSize: 18 });
    await waitFor(() => layouts === 2 && Number.parseFloat(core.nodes()[0]!.style('font-size')) >= 18);
    assert.equal(core.zoom(), before.zoom);
    assert.deepEqual(core.nodes('.semantic-selected').map(node => node.id()), before.selected);
    renderer.destroy();
});

test('latest theme wins while the graph runtime is loading', async () => {
    let resolveRuntime!: (runtime: RendererRuntime) => void;
    const pending = new Promise<RendererRuntime>(resolve => { resolveRuntime = resolve; });
    const harness = createRendererHarness({ runtime: pending });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), { groupsEnabled: false, expandedGroupPaths: new Set() });
    renderer.render(graphRequest(scene));
    const light = createGraphVisualTheme(key => defaultThemeValue(key, lightVariables));
    renderer.setTheme(light);
    resolveRuntime(createHeadlessRuntime(core => harness.setCore(core)));
    await waitFor(() => harness.core?.nodes().length === scene.nodes.length);
    assert.equal(harness.core!.nodes()[0]!.style('color'), 'rgb(52,59,88)');
    renderer.destroy();
});


test('collapsed group names wrap before truncating and keep only the node-count row', () => {
    const label = '▸ Lighting pipeline with a long descriptive group name that exceeds two rows\n12 nodes';
    const lines = fitCollapsedGroupLabel(label, 220, GRAPH_VISUAL_THEME).split('\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[0]!.includes('…'), false);
    assert.match(lines[1]!, /…$/);
    assert.equal(lines[2], '12 nodes');
});

test('expanded group text survives data updates without fixed-width pre-truncation', () => {
    const snapshot = createLegacyDebugViewModel(createNestedCapture());
    const scene = createGraphScene(snapshot, { groupsEnabled: true, expandedGroupPaths: new Set(snapshot.debugGroups.map(group => group.pathKey)) });
    const group = scene.nodes.find(node => node.kind === 'group')!;
    const core = cytoscape({ headless: true, elements: [{ data: { id: group.id } }] });
    try {
        updateElementData(core, scene);
        assert.equal(core.getElementById(group.id).data('detailLabel'), group.label);
        assert.equal(core.getElementById(group.id).data('displayLabel'), group.label);
        const style = createGraphStyles().find(entry => entry.selector === 'node[kind = "group"][collapsed = 0]')!;
        assert.ok('style' in style);
        assert.equal((style.style as Record<string, unknown>)['text-wrap'], 'ellipsis');
        assert.equal((style.style as Record<string, unknown>)['compound-sizing-wrt-labels'], 'exclude');
    } finally { core.destroy(); }
});


test('graph fonts use spare box space without exceeding width or height limits', () => {
    const base = GRAPH_VISUAL_THEME.fontSize;
    const short = graphLabelFontSize('Clear', 160, 36, GRAPH_VISUAL_THEME);
    assert.ok(short > base && short <= base * 1.25);
    assert.equal(graphLabelFontSize('A very long label that fills its row', 160, 36, GRAPH_VISUAL_THEME), base);
    const multiline = graphLabelFontSize('A\nB\nC', 160, 50, GRAPH_VISUAL_THEME);
    assert.ok(multiline * 3 * 1.2 <= 50);
});

test('explicit relation focus fades unrelated work without changing selection, viewport or layout', async context => {
    let layouts = 0;
    const harness = createRendererHarness({ layoutScene: async (_elk, scene) => { layouts++; return testLayout(scene, 10); } });
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedInternalCapture()), { groupsEnabled: false, expandedGroupPaths: new Set() });
    const selected: Selection = { kind: 'node', id: 'node:1' };
    renderer.render(graphRequest(scene, { selected }));
    await waitFor(() => harness.core?.nodes().length === scene.nodes.length);
    const core = harness.core!;
    core.zoom(1.1); core.pan({ x: 35, y: 21 });
    const before = { zoom: core.zoom(), pan: core.pan(), positions: core.nodes().map(node => [node.id(), node.position()]) };
    renderer.render({ ...graphRequest(scene, { selected }), focusRelations: true });
    assert.equal(core.getElementById('pass:node:1').hasClass('semantic-selected'), true);
    assert.equal(core.getElementById('pass:node:2').hasClass('semantic-muted'), false);
    assert.equal(core.getElementById('pass:node:3').hasClass('semantic-muted'), true);
    assert.equal(core.getElementById('pass:node:3').style('opacity'), '0.24');
    renderer.render({ ...graphRequest(scene, { selected, hovered: { kind: 'node', id: 'node:3' } }), focusRelations: true });
    assert.equal(core.getElementById('pass:node:3').style('opacity'), '1', 'hover remains readable outside focus');
    renderer.render(graphRequest(scene, { selected }));
    assert.equal(core.elements('.semantic-muted').length, 0);
    assert.equal(layouts, 1);
    assert.deepEqual({ zoom: core.zoom(), pan: core.pan(), positions: core.nodes().map(node => [node.id(), node.position()]) }, before);
});

test('viewport controls report zoom, clamp limits and fit existing selection without expanding or relayout', async context => {
    const harness = createRendererHarness();
    const renderer = new CytoscapeGraphRenderer(harness.host, harness.environment);
    context.after(() => renderer.destroy());
    const scene = createGraphScene(createLegacyDebugViewModel(createNestedCapture()), { groupsEnabled: true, expandedGroupPaths: new Set() });
    const selected: Selection = { kind: 'node', id: 'node:2' };
    const reported: number[] = [];
    renderer.render({ ...graphRequest(scene, { selected }), onViewportChange: zoom => reported.push(zoom) });
    await waitFor(() => harness.core?.nodes().length === scene.nodes.length);
    const core = harness.core!;
    const positions = core.nodes().map(node => [node.id(), node.position()]);
    renderer.resetZoom();
    assert.equal(core.zoom(), 1);
    renderer.zoomBy(1.25);
    assert.equal(core.zoom(), 1.25);
    assert.equal(reported.at(-1), 1.25);
    renderer.zoomBy(1000);
    assert.equal(core.zoom(), core.maxZoom());
    renderer.zoomBy(0.00001);
    assert.equal(core.zoom(), core.minZoom());
    const fits = recordTargetFits(core);
    renderer.fitSelection(selected);
    assert.deepEqual(fits.at(-1)?.ids, [graphGroupElementId(createLegacyDebugViewModel(createNestedCapture()).debugGroups[0]!.pathKey)]);
    assert.deepEqual(core.nodes().map(node => [node.id(), node.position()]), positions);
    assert.equal(core.nodes('[kind="group"][collapsed=0]').length, 0);
});
