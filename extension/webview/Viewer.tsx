import React, { useEffect, useRef, useState } from 'react';
import * as T from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { rpc } from './bridge';

const colors: Record<string, string> = {
  H: '#e6edf3',
  C: '#859db7',
  N: '#438df7',
  O: '#f56d7a',
  Si: '#64b5ff',
  S: '#ebce68',
  P: '#e99d5e',
  F: '#75ceaa',
  Cl: '#75ceaa',
  Fe: '#e98c6c',
  Cu: '#dcab76',
  Nb: '#84a8ef',
  Te: '#ddb366',
  Hf: '#99acdf',
  Ti: '#b0a2f3',
};
const elementColor = (symbol: string) => colors[symbol] || '#b1a2e8';
type Site = { position: number[]; index: number; symbol: string; is_ghost: boolean; shift?: number[] };
function disposeGroup(group: T.Group) {
  group.traverse((o: any) => {
    o.geometry?.dispose();
    o.material?.dispose();
    if (o.isInstancedMesh) o.dispose();
  });
  group.clear();
}

function mount(div: HTMLDivElement, axes: SVGSVGElement, select: (i: number, event: PointerEvent) => void) {
  const renderer = new T.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  div.appendChild(renderer.domElement);
  const scene = new T.Scene();
  const camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.01, 10000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.minZoom = 0.01;
  controls.maxZoom = 500;
  scene.add(new T.AmbientLight('#ffffff', 1.65));
  const light = new T.DirectionalLight('#ffffff', 2.75);
  light.position.set(15, 25, 30);
  scene.add(light);
  const fill = new T.DirectionalLight('#90b9ff', 0.9);
  fill.position.set(-15, 5, -10);
  scene.add(fill);
  const group = new T.Group();
  scene.add(group);
  const center = new T.Vector3(),
    direction = new T.Vector3();
  const initial = new T.Vector3(1.1, -1.5, 1).normalize();
  let width = 1,
    height = 1,
    span = 3,
    radius = 0.25;
  let sites: Site[] = [],
    lattice: T.Vector3[] = [],
    selection: number[] = [],
    signature = '';
  let atoms: T.InstancedMesh | undefined,
    rings: T.InstancedMesh | undefined,
    sticks: T.InstancedMesh | undefined,
    density: T.MeshStandardMaterial | undefined;
  let edges: [number, number][] = [];
  const vector = new T.Vector3(),
    end = new T.Vector3(),
    scale = new T.Vector3(),
    quat = new T.Quaternion(),
    matrix = new T.Matrix4();
  const up = new T.Vector3(0, 1, 0);
  function render() {
    renderer.render(scene, camera);
    lattice.forEach((v, i) => {
      const axis = axes.children[i];
      if (!axis) return;
      vector.copy(v).normalize().transformDirection(camera.matrixWorldInverse);
      const attr = (n: number, x: string, y: string, r: number) => {
        axis.children[n].setAttribute(x, String(34 + r * vector.x));
        axis.children[n].setAttribute(y, String(34 - r * vector.y));
      };
      attr(0, 'x2', 'y2', 19);
      attr(1, 'x', 'y', 27);
    });
  }
  controls.addEventListener('change', render);
  function updateProjection() {
    const aspect = width / height;
    camera.top = span / 2;
    camera.bottom = -camera.top;
    camera.right = camera.top * aspect;
    camera.left = -camera.right;
    camera.updateProjectionMatrix();
  }
  function fit(dir?: T.Vector3) {
    direction.copy(dir || initial).normalize();
    camera.position.copy(center).addScaledVector(direction, span * 4);

    camera.near = span * 0.001;
    camera.far = span * 12;
    controls.target.copy(center);
    camera.zoom = 1;
    camera.lookAt(center);
    camera.updateMatrixWorld();
    // Fit projected bounds with room for the toolbar and legend, including tall vacuum cells.
    let dx = 1,
      dy = 1;
    group.updateMatrixWorld(true);
    const include = (v: T.Vector3, pad: number) => {
      vector.copy(v).applyMatrix4(camera.matrixWorldInverse);
      dx = Math.max(dx, Math.abs(vector.x) + pad);
      dy = Math.max(dy, Math.abs(vector.y) + pad);
    };
    sites.forEach((s) => include(end.fromArray(s.position), radius));
    for (const child of group.children)
      if (
        child instanceof T.LineSegments ||
        (child instanceof T.Mesh && !(child instanceof T.InstancedMesh))
      ) {
        const a = child.geometry.getAttribute('position');
        for (let i = 0; i < a.count; i++) include(end.fromBufferAttribute(a, i), 0);
      }
    camera.zoom = (0.78 * span) / (2 * Math.max((dx * height) / width, dy));
    updateProjection();
    controls.update();
    render();
  }
  function resize() {
    if (!div.clientWidth || !div.clientHeight) return;
    const aspect = width / height;
    width = div.clientWidth;
    height = div.clientHeight;
    renderer.setSize(width, height);
    camera.zoom *= Math.min(1, width / height / aspect);
    updateProjection();
    render();
  }
  resize();
  const observer = new ResizeObserver(resize);
  observer.observe(div);
  const ray = new T.Raycaster();
  let down = { x: 0, y: 0 };
  const pointerDown = (e: PointerEvent) => {
    down = { x: e.clientX, y: e.clientY };
  };
  const click = (e: PointerEvent) => {
    if (!atoms || e.button !== 0 || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
    const r = renderer.domElement.getBoundingClientRect();
    ray.setFromCamera(
      new T.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, (-(e.clientY - r.top) / r.height) * 2 + 1),
      camera,
    );
    const hit = ray.intersectObject(atoms)[0];
    if (hit?.instanceId !== undefined) select(sites[hit.instanceId].index, e);
  };
  renderer.domElement.addEventListener('pointerdown', pointerDown);
  renderer.domElement.addEventListener('pointerup', click);
  function highlight(ids: number[]) {
    selection = ids;
    if (!atoms || !rings) return;
    const chosen = new Set(ids);
    let count = 0;
    sites.forEach((s, i) => {
      if (!chosen.has(s.index) || s.is_ghost) return;
      atoms!.getMatrixAt(i, matrix);
      matrix.scale(scale.setScalar(1.22));
      rings!.setMatrixAt(count++, matrix);
    });
    rings.count = count;
    rings.instanceMatrix.needsUpdate = true;
    rings.frustumCulled = false;
    render();
  }
  function position(coords?: number[][]) {
    if (!atoms) return;
    const point = (site: Site, dest: T.Vector3) => dest.fromArray(coords?.[site.index] || site.position);
    quat.identity();
    sites.forEach((site, i) => {
      point(site, vector);
      scale.setScalar(radius * (site.is_ghost ? 0.74 : 1));
      atoms!.setMatrixAt(i, matrix.compose(vector, quat, scale));
    });
    atoms.instanceMatrix.needsUpdate = true;
    atoms.computeBoundingSphere();
    if (sticks) {
      edges.forEach(([a, b], i) => {
        point(sites[a], vector);
        point(sites[b], end).sub(vector);
        scale.set(0.068, end.length(), 0.068);
        vector.addScaledVector(end, 0.5);
        quat.setFromUnitVectors(up, end.normalize());
        sticks!.setMatrixAt(i, matrix.compose(vector, quat, scale));
      });
      sticks.instanceMatrix.needsUpdate = true;
      sticks.computeBoundingSphere();
    }
    highlight(selection);
  }
  function update(data: any, cell: boolean, bonds: boolean, ghosts: boolean, style: string, surface: any) {
    disposeGroup(group);
    sticks = undefined;
    density = undefined;
    lattice = data.lattice.map((v: number[]) => new T.Vector3().fromArray(v));
    sites =
      data.sites ||
      data.cart_coords.map((position: number[], index: number) => ({
        position,
        index,
        symbol: data.species[index],
        is_ghost: false,
      }));
    edges = data.bonds || [];
    if (!ghosts) {
      const indices = new Map<number, number>();
      sites = sites.filter((s, i) => {
        if (s.is_ghost) return false;
        indices.set(i, indices.size);
        return true;
      });
      edges = edges
        .filter(([a, b]) => indices.has(a) && indices.has(b))
        .map(([a, b]) => [indices.get(a)!, indices.get(b)!]);
    }
    radius = style === 'space' ? 0.7 : 0.25;
    const segments = sites.length > 3000 ? 10 : 24;
    atoms = new T.InstancedMesh(
      new T.SphereGeometry(1, segments, segments - 2),
      new T.MeshStandardMaterial({ roughness: 0.36, metalness: 0.08 }),
      sites.length,
    );
    group.add(atoms);
    const box = new T.Box3();
    sites.forEach((site, i) => {
      box.expandByPoint(vector.fromArray(site.position));
      const color = new T.Color(elementColor(site.symbol));
      if (site.is_ghost) color.lerp(new T.Color('#687483'), 0.48);
      atoms!.setColorAt(i, color);
    });
    rings = new T.InstancedMesh(
      new T.SphereGeometry(1, 16, 12),
      new T.MeshBasicMaterial({ color: '#ffc143', side: T.BackSide }),
      sites.length,
    );
    rings.count = 0;
    group.add(rings);
    if (cell) {
      const lines = data.edges.flatMap((e: number[][]) => e.flat());
      const geom = new T.BufferGeometry();
      geom.setAttribute('position', new T.Float32BufferAttribute(lines, 3));
      group.add(
        new T.LineSegments(
          geom,
          new T.LineBasicMaterial({ color: '#8394a6', transparent: true, opacity: 0.7 }),
        ),
      );
      for (const v of data.edges.flat()) box.expandByPoint(vector.fromArray(v));
    }
    if (bonds && style !== 'space' && edges.length) {
      sticks = new T.InstancedMesh(
        new T.CylinderGeometry(1, 1, 1, 10),
        new T.MeshStandardMaterial({ color: '#7797b7', roughness: 0.4 }),
        edges.length,
      );
      group.add(sticks);
    }
    if (surface?.vertices?.length) {
      const geom = new T.BufferGeometry();
      geom.setAttribute('position', new T.Float32BufferAttribute(surface.vertices.flat(), 3));
      geom.setAttribute('normal', new T.Float32BufferAttribute(surface.normals.flat(), 3));
      geom.setIndex(surface.triangles.flat());
      density = new T.MeshStandardMaterial({
        color: '#39b9af',
        transparent: true,
        opacity: 0.55,
        side: T.DoubleSide,
        depthWrite: false,
        roughness: 0.45,
      });
      group.add(new T.Mesh(geom, density));
      geom.computeBoundingBox();
      if (geom.boundingBox) box.union(geom.boundingBox);
    }
    box.getCenter(center);
    const sig = JSON.stringify([data.n_atoms, ...lattice.map((v) => v.length().toFixed(1)), cell, ghosts]);
    position();
    if (sig !== signature) {
      signature = sig;
      span = Math.max(box.getSize(vector).length(), 3);
      const lengths = lattice.map((v) => v.length());
      const longest = lengths.indexOf(Math.max(...lengths));
      const slab = lengths[longest] > 2.5 * Math.max(...lengths.filter((_, i) => i !== longest));
      if (slab) initial.copy(lattice[longest]).normalize();
      else initial.set(1.1, -1.5, 1).normalize();
      fit();
    }
  }
  function png() {
    const factor = Math.min(3, 4096 / Math.max(width, height));
    const ratio = renderer.getPixelRatio();
    try {
      renderer.setPixelRatio(factor);
      render();
      return renderer.domElement.toDataURL('image/png').split(',')[1];
    } finally {
      renderer.setPixelRatio(ratio);
      render();
    }
  }
  return {
    fit,
    update,
    highlight,
    camera: () => ({
      position: camera.position.toArray(),
      target: controls.target.toArray(),
      up: camera.up.toArray(),
      zoom: camera.zoom,
    }),
    orient: (name: string) => {
      if (name === 'fit') return fit();
      const i = ['a', 'b', 'c'].indexOf(name[0]);
      if (!lattice[i]) throw Error('No lattice is available for this view.');
      if (!name.endsWith('*')) return fit(lattice[i]);
      const reciprocal = new T.Vector3().crossVectors(lattice[(i + 1) % 3], lattice[(i + 2) % 3]);
      if (reciprocal.dot(lattice[i]) < 0) reciprocal.negate();
      if (!reciprocal.lengthSq()) throw Error('The reciprocal direction is undefined.');
      fit(reciprocal);
    },
    frame: () => {
      render();
      return renderer.domElement;
    },
    position,
    png,
    opacity: (value: number) => {
      if (density) {
        density.opacity = value;
        render();
      }
    },
    dispose() {
      observer.disconnect();
      controls.dispose();
      disposeGroup(group);
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}

export type ViewerHandle = Pick<ReturnType<typeof mount>, 'camera' | 'orient' | 'frame'>;

export function Viewer({
  viewerRef,
  data,
  selected = [],
  onSelect = () => {},
  surface,
  opacity = 0.55,
  positions,
  cell = true,
  bonds = true,
  ghosts = true,
  style = 'ball',
  onError,
}: {
  viewerRef?: React.MutableRefObject<ViewerHandle | null>;
  data: any;
  selected?: number[];
  onSelect?: (i: number, multi: boolean) => void;
  surface?: any;
  opacity?: number;
  positions?: number[][];
  cell?: boolean;
  bonds?: boolean;
  ghosts?: boolean;
  style?: string;
  onError?: (e: string) => void;
}) {
  const root = useRef<HTMLDivElement>(null),
    axes = useRef<SVGSVGElement>(null),
    api = useRef<ReturnType<typeof mount> | null>(null),
    callback = useRef(onSelect);
  callback.current = onSelect;
  const [failure, setFailure] = useState('');
  useEffect(() => {
    if (!root.current || !axes.current) return;
    try {
      api.current = mount(root.current, axes.current, (id, e) =>
        callback.current(id, e.shiftKey || e.metaKey || e.ctrlKey),
      );
      if (viewerRef) viewerRef.current = api.current;
    } catch {
      setFailure('WebGL is unavailable. Enable graphics acceleration to view structures.');
      return;
    }
    return () => {
      if (viewerRef) viewerRef.current = null;
      api.current?.dispose();
      api.current = null;
    };
  }, []);
  const displayGhosts = ghosts && !positions;
  useEffect(() => {
    api.current?.update(data, cell, bonds, displayGhosts, style, surface);
  }, [data, surface, cell, bonds, displayGhosts, style]);
  useEffect(() => {
    api.current?.opacity(opacity);
  }, [opacity, data, surface, cell, bonds, displayGhosts, style]);
  useEffect(() => {
    api.current?.position(positions);
  }, [positions, data, surface, cell, bonds, displayGhosts, style]);
  useEffect(() => {
    api.current?.highlight(selected);
  }, [selected, data, surface, cell, bonds, displayGhosts, style]);
  const exportPng = async () => {
    try {
      const content = api.current?.png();
      if (content) await rpc('exportData', { name: 'structure.png', content, base64: true });
    } catch (e) {
      onError?.(String(e));
    }
  };
  return (
    <div className="viewer-shell">
      <div className="viewport" ref={root} />
      <div className="viewer-toolbar">
        <button title="Fit structure (reset camera)" onClick={() => api.current?.fit()}>
          Fit
        </button>
        {['a', 'b', 'c'].map((name) => (
          <button key={name} title={'Look along lattice ' + name} onClick={() => api.current?.orient(name)}>
            {name}
          </button>
        ))}
        <span />
        <button
          disabled={!!failure}
          title="Export transparent PNG at up to 3× display size"
          onClick={exportPng}
        >
          Save PNG
        </button>
      </div>
      <div className="viewer-guide">Drag to orbit · scroll to zoom · right-drag to pan</div>
      <div className="element-legend">
        {[...new Set<string>(data?.species || [])].map((el) => (
          <span key={el}>
            <i style={{ background: elementColor(el) }} />
            {el}
          </span>
        ))}
      </div>
      <svg
        className="axes-key"
        width="74"
        height="74"
        viewBox="0 0 68 68"
        ref={axes}
        aria-label="Projected lattice directions"
      >
        {['a', 'b', 'c'].map((name, i) => (
          <g key={name} color={['#da6666', '#289b80', '#4287de'][i]}>
            <line x1={34} y1={34} stroke="currentColor" strokeWidth={2} />
            <text fill="currentColor" textAnchor="middle" dominantBaseline="middle" fontSize={12}>
              {name}
            </text>
          </g>
        ))}
      </svg>
      {failure && <div className="empty">{failure}</div>}
    </div>
  );
}
