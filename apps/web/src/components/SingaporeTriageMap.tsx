import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  computeFocusCameraPose,
  DEFAULT_CAMERA_POSE,
  geoToShapePoint,
  geoToWorld,
  ISLAND_SURFACE_Y,
  JURONG_ISLAND,
  lerpCameraPose,
  PULAU_UBIN_ISLAND,
  resolveAacHub,
  SENTOSA_ISLAND,
  SINGAPORE_MAIN_ISLAND,
  SINGAPORE_TOWNS,
  type CameraPose,
  type PlacedSeniorMarker,
} from '../singaporeMap';
import { SeniorMapMarker } from './SeniorMapMarker';

export interface SingaporeTriageMapProps {
  markers: PlacedSeniorMarker[];
  selectedCaseId: string | null;
  orgName?: string | null;
  orgId?: string | null;
  resetSignal: number;
  onSelectMarker: (marker: PlacedSeniorMarker) => void;
  children?: ReactNode;
}

const TRANSITION_MS = 650;

/** Key landmark towns shown as subtle ambient map captions on the island surface. */
const LANDMARK_TOWN_IDS = new Set([
  'tiong-bahru',
  'toa-payoh',
  'bedok',
  'tampines',
  'ang-mo-kio',
  'jurong-east',
  'yishun',
  'woodlands',
]);

function pointInPolygon(x: number, y: number, poly: readonly [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]![0];
    const yi = poly[i]![1];
    const xj = poly[j]![0];
    const yj = poly[j]![1];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function buildExtrudedIsland(
  coords: readonly [number, number][],
  depth: number,
  topMaterial: THREE.Material,
  sideMaterial: THREE.Material,
): { mesh: THREE.Mesh; rim: THREE.LineLoop } {
  const shapePoints = coords.map(([lng, lat]) => geoToShapePoint(lng, lat));
  const shape = new THREE.Shape();
  shapePoints.forEach(([x, y], index) => {
    if (index === 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  });
  shape.closePath();

  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: true,
    bevelThickness: 0.08,
    bevelSize: 0.06,
    bevelSegments: 3,
    curveSegments: 12,
  });
  geometry.rotateX(-Math.PI / 2);

  const mesh = new THREE.Mesh(geometry, [topMaterial, sideMaterial]);
  mesh.castShadow = true;
  mesh.receiveShadow = true;

  // Deep Kopi Leaf Green (#1E4638) perimeter contour rim along top edge of island
  const rimY = depth + 0.084;
  const rimVerts: number[] = [];
  for (const [lng, lat] of coords) {
    const w = geoToWorld(lat, lng, rimY);
    rimVerts.push(w.x, w.y, w.z);
  }
  const rimGeo = new THREE.BufferGeometry();
  rimGeo.setAttribute('position', new THREE.Float32BufferAttribute(rimVerts, 3));
  const rimMat = new THREE.LineBasicMaterial({
    color: 0x1e4638,
    transparent: true,
    opacity: 0.78,
  });
  const rim = new THREE.LineLoop(rimGeo, rimMat);

  return { mesh, rim };
}

function buildIslandTopoGrid(coords: readonly [number, number][], y: number): THREE.LineSegments {
  const poly = coords.map(([lng, lat]) => geoToShapePoint(lng, lat));
  const xs = poly.map(([x]) => x);
  const ys = poly.map(([, py]) => py);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);

  const step = 0.42;
  const sampleStep = 0.08;
  const positions: number[] = [];

  // North-south lines
  for (let gx = Math.ceil(minX / step) * step; gx <= maxX; gx += step) {
    let prevInside = false;
    let segStartY = 0;
    for (let gy = minY; gy <= maxY + sampleStep; gy += sampleStep) {
      const inside = pointInPolygon(gx, gy, poly);
      if (inside && !prevInside) segStartY = gy;
      else if (!inside && prevInside) {
        positions.push(gx, y, -segStartY, gx, y, -(gy - sampleStep));
      }
      prevInside = inside;
    }
  }

  // East-west lines
  for (let gy = Math.ceil(minY / step) * step; gy <= maxY; gy += step) {
    let prevInside = false;
    let segStartX = 0;
    for (let gx = minX; gx <= maxX + sampleStep; gx += sampleStep) {
      const inside = pointInPolygon(gx, gy, poly);
      if (inside && !prevInside) segStartX = gx;
      else if (!inside && prevInside) {
        positions.push(segStartX, y, -gy, gx - sampleStep, y, -gy);
      }
      prevInside = inside;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const mat = new THREE.LineBasicMaterial({
    color: 0x1e4638,
    transparent: true,
    opacity: 0.12,
  });
  return new THREE.LineSegments(geo, mat);
}

function createCrimsonHaloTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const grad = ctx.createRadialGradient(128, 128, 8, 128, 128, 126);
  grad.addColorStop(0, 'rgba(200, 62, 59, 0.36)');
  grad.addColorStop(0.35, 'rgba(200, 62, 59, 0.16)');
  grad.addColorStop(0.7, 'rgba(200, 62, 59, 0.04)');
  grad.addColorStop(1, 'rgba(200, 62, 59, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);
  const texture = new THREE.CanvasTexture(canvas);
  texture.needsUpdate = true;
  return texture;
}

/** Graceful 2D SVG Singapore island fallback if WebGL is unavailable in the browser. */
function FallbackSingaporeSvg({
  markers,
  selectedCaseId,
  hub,
  onSelectMarker,
}: {
  markers: PlacedSeniorMarker[];
  selectedCaseId: string | null;
  hub: ReturnType<typeof resolveAacHub>;
  onSelectMarker: (marker: PlacedSeniorMarker) => void;
}) {
  const minLng = 103.60;
  const maxLng = 104.05;
  const minLat = 1.23;
  const maxLat = 1.48;
  const toSvg = (lng: number, lat: number): [number, number] => [
    ((lng - minLng) / (maxLng - minLng)) * 1000,
    ((maxLat - lat) / (maxLat - minLat)) * 580,
  ];
  const polyPath = (coords: readonly [number, number][]) =>
    coords
      .map(([lng, lat], i) => {
        const [x, y] = toSvg(lng, lat);
        return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ') + ' Z';
  const [hubX, hubY] = toSvg(hub.lng, hub.lat);

  return (
    <div className="sg-map-fallback" role="region" aria-label="Singapore triage map">
      <svg className="sg-map-fallback-svg" viewBox="0 0 1000 580" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
        <defs>
          <radialGradient id="sg-red-dot-glow" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#C83E3B" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#C83E3B" stopOpacity="0" />
          </radialGradient>
        </defs>
        <circle cx={hubX} cy={hubY} r="130" fill="url(#sg-red-dot-glow)" />
        <path d={polyPath(SINGAPORE_MAIN_ISLAND)} fill="#EAE6DC" stroke="#1E4638" strokeWidth="2.5" />
        <path d={polyPath(SENTOSA_ISLAND)} fill="#EAE6DC" stroke="#1E4638" strokeWidth="2" />
        <path d={polyPath(JURONG_ISLAND)} fill="#EAE6DC" stroke="#1E4638" strokeWidth="2" />
        <path d={polyPath(PULAU_UBIN_ISLAND)} fill="#EAE6DC" stroke="#1E4638" strokeWidth="1.8" />
        <circle cx={hubX} cy={hubY} r="6" fill="#C83E3B" />
      </svg>
      <div className="sg-map-overlay">
        {markers.map((marker) => {
          const leftPct = ((marker.lng - minLng) / (maxLng - minLng)) * 100;
          const topPct = ((maxLat - marker.lat) / (maxLat - minLat)) * 100;
          return (
            <div
              key={marker.item.caseId}
              className="sg-marker-anchor"
              style={{ left: `${leftPct}%`, top: `${topPct}%` }}
            >
              <SeniorMapMarker
                marker={marker}
                selected={selectedCaseId === marker.item.caseId}
                dimmed={Boolean(selectedCaseId && selectedCaseId !== marker.item.caseId)}
                onSelect={onSelectMarker}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function SingaporeTriageMap({
  markers,
  selectedCaseId,
  orgName,
  orgId,
  resetSignal,
  onSelectMarker,
  children,
}: SingaporeTriageMapProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasHostRef = useRef<HTMLDivElement>(null);
  const markerNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const townNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const hubNodeRef = useRef<HTMLDivElement>(null);

  const [webglFailed, setWebglFailed] = useState(false);

  const hub = useMemo(() => resolveAacHub(orgName, orgId), [orgName, orgId]);
  const hubWorld = useMemo(() => geoToWorld(hub.lat, hub.lng, ISLAND_SURFACE_Y + 0.02), [hub]);
  const landmarkTowns = useMemo(
    () =>
      SINGAPORE_TOWNS.filter((t) => LANDMARK_TOWN_IDS.has(t.id)).map((t) => ({
        ...t,
        world: geoToWorld(t.lat, t.lng, ISLAND_SURFACE_Y + 0.01),
      })),
    [],
  );

  // Refs synced into the animation loop without tearing down WebGL on filter/selection updates.
  const markersRef = useRef<PlacedSeniorMarker[]>(markers);
  markersRef.current = markers;

  const selectedIdRef = useRef<string | null>(selectedCaseId);
  selectedIdRef.current = selectedCaseId;

  const hubWorldRef = useRef(hubWorld);
  hubWorldRef.current = hubWorld;

  const transitionTriggerRef = useRef<((targetPose: CameraPose) => void) | null>(null);
  const beaconGroupRef = useRef<THREE.Group | null>(null);

  // Trigger Stage 1 smooth camera fly-in when a senior is clicked, or smooth glide-out on close.
  useEffect(() => {
    const trigger = transitionTriggerRef.current;
    if (!trigger) return;
    if (selectedCaseId) {
      const targetMarker = markersRef.current.find((m) => m.item.caseId === selectedCaseId);
      if (targetMarker) {
        trigger(computeFocusCameraPose(targetMarker.world));
        return;
      }
    }
    trigger(DEFAULT_CAMERA_POSE);
  }, [selectedCaseId]);

  // Explicit Reset Camera action.
  useEffect(() => {
    if (resetSignal > 0) {
      transitionTriggerRef.current?.(DEFAULT_CAMERA_POSE);
    }
  }, [resetSignal]);

  // Keep crimson AAC beacon synchronized when switching organizations.
  useEffect(() => {
    if (beaconGroupRef.current) {
      beaconGroupRef.current.position.set(hubWorld.x, ISLAND_SURFACE_Y + 0.015, hubWorld.z);
    }
  }, [hubWorld]);

  useEffect(() => {
    const host = canvasHostRef.current;
    if (!host) return;

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: 'high-performance',
      });
    } catch {
      setWebglFailed(true);
      return;
    }

    const width = Math.max(host.clientWidth, 320);
    const height = Math.max(host.clientHeight, 320);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.04;
    renderer.domElement.className = 'sg-map-canvas';
    renderer.domElement.setAttribute('aria-hidden', 'true');
    host.appendChild(renderer.domElement);

    const scene = new THREE.Scene();

    // Isometric-inspired angled perspective camera (~42° pitch)
    const camera = new THREE.PerspectiveCamera(38, width / height, 0.1, 100);
    camera.position.set(...DEFAULT_CAMERA_POSE.position);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(...DEFAULT_CAMERA_POSE.target);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.minPolarAngle = 0.28;
    controls.maxPolarAngle = Math.PI / 2.35; // Prevent flipping beneath the island
    controls.minDistance = 2.6;
    controls.maxDistance = 17.5;
    controls.panSpeed = 0.7;
    controls.rotateSpeed = 0.65;
    controls.update();

    // Soft hemisphere + warm directional key light casting gentle ambient shadows
    const hemiLight = new THREE.HemisphereLight(0xfefcf7, 0xd4cfc2, 1.18);
    hemiLight.position.set(0, 12, 0);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xfff4e0, 1.05);
    keyLight.position.set(5.5, 11.5, 6.5);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.camera.near = 2;
    keyLight.shadow.camera.far = 28;
    keyLight.shadow.camera.left = -8;
    keyLight.shadow.camera.right = 8;
    keyLight.shadow.camera.top = 6;
    keyLight.shadow.camera.bottom = -6;
    keyLight.shadow.bias = -0.0006;
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0xd9e8df, 0.42);
    rimLight.position.set(-7, 5, -6);
    scene.add(rimLight);

    // Subtle ground shadow catcher & nautical bathymetry rings
    const shadowPlaneGeo = new THREE.PlaneGeometry(28, 22);
    shadowPlaneGeo.rotateX(-Math.PI / 2);
    const shadowPlaneMat = new THREE.ShadowMaterial({ opacity: 0.14, color: 0x1e4638 });
    const shadowPlane = new THREE.Mesh(shadowPlaneGeo, shadowPlaneMat);
    shadowPlane.position.y = -0.09;
    shadowPlane.receiveShadow = true;
    scene.add(shadowPlane);

    // Subtle water contour rings around Singapore
    const contourGroup = new THREE.Group();
    const contourRadii = [5.6, 6.9, 8.4];
    for (const r of contourRadii) {
      const ringGeo = new THREE.RingGeometry(r, r + 0.018, 96);
      ringGeo.rotateX(-Math.PI / 2);
      const ringMat = new THREE.MeshBasicMaterial({
        color: 0x1e4638,
        transparent: true,
        opacity: 0.06,
        side: THREE.DoubleSide,
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.position.set(0, -0.07, 0.1);
      ring.scale.set(1.16, 1, 0.72);
      contourGroup.add(ring);
    }
    scene.add(contourGroup);

    // Matte warm alabaster/sage-tinted stone materials
    const islandTopMat = new THREE.MeshStandardMaterial({
      color: 0xeae6dc,
      roughness: 0.88,
      metalness: 0.02,
    });
    const islandSideMat = new THREE.MeshStandardMaterial({
      color: 0xd8d1c2,
      roughness: 0.92,
      metalness: 0.02,
    });

    // Extruded Singapore Main Island, Sentosa, Jurong Island & Pulau Ubin
    const islandsGroup = new THREE.Group();
    const mainIsland = buildExtrudedIsland(SINGAPORE_MAIN_ISLAND, 0.2, islandTopMat, islandSideMat);
    const sentosa = buildExtrudedIsland(SENTOSA_ISLAND, 0.14, islandTopMat, islandSideMat);
    const jurong = buildExtrudedIsland(JURONG_ISLAND, 0.14, islandTopMat, islandSideMat);
    const ubin = buildExtrudedIsland(PULAU_UBIN_ISLAND, 0.13, islandTopMat, islandSideMat);
    islandsGroup.add(
      mainIsland.mesh,
      mainIsland.rim,
      sentosa.mesh,
      sentosa.rim,
      jurong.mesh,
      jurong.rim,
      ubin.mesh,
      ubin.rim,
    );

    // Subtle topographical grid lines etched on top of the main island
    const topoGrid = buildIslandTopoGrid(SINGAPORE_MAIN_ISLAND, ISLAND_SURFACE_Y + 0.006);
    islandsGroup.add(topoGrid);
    scene.add(islandsGroup);

    // Subtle glowing crimson "Little Red Dot" halo beneath Singapore
    const haloTexture = createCrimsonHaloTexture();
    let haloMesh: THREE.Mesh | null = null;
    if (haloTexture) {
      const haloGeo = new THREE.PlaneGeometry(6.8, 6.8);
      haloGeo.rotateX(-Math.PI / 2);
      const haloMat = new THREE.MeshBasicMaterial({
        map: haloTexture,
        transparent: true,
        depthWrite: false,
        opacity: 0.72,
      });
      haloMesh = new THREE.Mesh(haloGeo, haloMat);
      haloMesh.position.set(hubWorldRef.current.x, -0.05, hubWorldRef.current.z);
      scene.add(haloMesh);
    }

    // Active AAC Hub Crimson Beacon ("Little Red Dot" landmark on the surface)
    const beaconGroup = new THREE.Group();
    beaconGroup.position.set(hubWorldRef.current.x, ISLAND_SURFACE_Y + 0.015, hubWorldRef.current.z);
    const coreDotGeo = new THREE.CylinderGeometry(0.095, 0.115, 0.04, 24);
    const coreDotMat = new THREE.MeshStandardMaterial({
      color: 0xc83e3b,
      emissive: 0xc83e3b,
      emissiveIntensity: 0.45,
      roughness: 0.35,
    });
    const coreDot = new THREE.Mesh(coreDotGeo, coreDotMat);
    beaconGroup.add(coreDot);

    const pulseRingGeo = new THREE.RingGeometry(0.14, 0.2, 36);
    pulseRingGeo.rotateX(-Math.PI / 2);
    const pulseRingMat = new THREE.MeshBasicMaterial({
      color: 0xc83e3b,
      transparent: true,
      opacity: 0.55,
      side: THREE.DoubleSide,
    });
    const pulseRing = new THREE.Mesh(pulseRingGeo, pulseRingMat);
    pulseRing.position.y = 0.008;
    beaconGroup.add(pulseRing);

    scene.add(beaconGroup);
    beaconGroupRef.current = beaconGroup;

    // Camera transition state
    let transition: { from: CameraPose; to: CameraPose; startedAt: number } | null = null;
    let userInteracting = false;
    const reducedMotion =
      typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    const startTransition = (to: CameraPose) => {
      if (reducedMotion) {
        camera.position.set(...to.position);
        controls.target.set(...to.target);
        controls.update();
        transition = null;
        return;
      }
      transition = {
        from: {
          position: [camera.position.x, camera.position.y, camera.position.z],
          target: [controls.target.x, controls.target.y, controls.target.z],
        },
        to,
        startedAt: performance.now(),
      };
    };
    transitionTriggerRef.current = startTransition;

    const onControlStart = () => {
      userInteracting = true;
      // Allow manual orbit to take over when not locked onto a selected senior
      if (!selectedIdRef.current) transition = null;
    };
    const onControlEnd = () => {
      userInteracting = false;
    };
    controls.addEventListener('start', onControlStart);
    controls.addEventListener('end', onControlEnd);

    // Responsive ResizeObserver
    const resize = () => {
      const nextW = Math.max(host.clientWidth, 1);
      const nextH = Math.max(host.clientHeight, 1);
      camera.aspect = nextW / nextH;
      camera.updateProjectionMatrix();
      renderer.setSize(nextW, nextH, false);
    };
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    observer?.observe(host);

    // Reusable vector for per-frame 3D-to-2D screen projection
    const projected = new THREE.Vector3();
    let rafId = 0;
    const startTime = performance.now();

    const projectToOverlay = (el: HTMLDivElement | undefined | null, wx: number, wy: number, wz: number) => {
      if (!el) return;
      projected.set(wx, wy, wz);
      projected.project(camera);
      const cw = host.clientWidth;
      const ch = host.clientHeight;
      if (projected.z > 1 || projected.z < -1) {
        el.style.opacity = '0';
        el.style.pointerEvents = 'none';
        return;
      }
      const sx = (projected.x * 0.5 + 0.5) * cw;
      const sy = (-projected.y * 0.5 + 0.5) * ch;
      el.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0)`;
      el.style.opacity = '';
      el.style.pointerEvents = '';
    };

    const animate = (now: number) => {
      rafId = requestAnimationFrame(animate);

      if (transition) {
        const elapsed = now - transition.startedAt;
        const t = Math.min(1, elapsed / TRANSITION_MS);
        const pose = lerpCameraPose(transition.from, transition.to, t);
        camera.position.set(...pose.position);
        controls.target.set(...pose.target);
        if (t >= 1) transition = null;
      } else if (!selectedIdRef.current && !userInteracting && !reducedMotion) {
        // Gentle idle orbital drift around Singapore when unselected
        const offset = camera.position.clone().sub(controls.target);
        offset.applyAxisAngle(new THREE.Vector3(0, 1, 0), 0.00055);
        camera.position.copy(controls.target).add(offset);
      }

      controls.update();

      // Subtle breathing pulse for the crimson "Little Red Dot" AAC beacon
      const pulsePhase = ((now - startTime) % 2400) / 2400;
      const pulseScale = 1 + pulsePhase * 2.1;
      pulseRing.scale.set(pulseScale, pulseScale, 1);
      pulseRingMat.opacity = (1 - pulsePhase) * 0.52;

      if (haloMesh) {
        haloMesh.position.x = hubWorldRef.current.x;
        haloMesh.position.z = hubWorldRef.current.z;
      }

      renderer.render(scene, camera);

      // Project all senior markers, AAC hub label, and ambient town labels to 2D screen space
      for (const m of markersRef.current) {
        const node = markerNodesRef.current.get(m.item.caseId);
        projectToOverlay(node, m.world.x, m.world.y, m.world.z);
      }
      for (const t of landmarkTowns) {
        const node = townNodesRef.current.get(t.id);
        projectToOverlay(node, t.world.x, t.world.y, t.world.z);
      }
      projectToOverlay(hubNodeRef.current, hubWorldRef.current.x, hubWorldRef.current.y + 0.04, hubWorldRef.current.z);
    };

    rafId = requestAnimationFrame(animate);

    return () => {
      cancelAnimationFrame(rafId);
      transitionTriggerRef.current = null;
      beaconGroupRef.current = null;
      observer?.disconnect();
      controls.removeEventListener('start', onControlStart);
      controls.removeEventListener('end', onControlEnd);
      controls.dispose();

      scene.traverse((obj) => {
        if ('geometry' in obj && obj.geometry instanceof THREE.BufferGeometry) {
          obj.geometry.dispose();
        }
        if ('material' in obj && obj.material) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const mat of mats) {
            if (mat instanceof THREE.Material) {
              if ('map' in mat && mat.map instanceof THREE.Texture) mat.map.dispose();
              mat.dispose();
            }
          }
        }
      });

      renderer.dispose();
      renderer.domElement.remove();
    };
  }, [landmarkTowns]);

  return (
    <div
      ref={stageRef}
      className={`sg-map-stage${selectedCaseId ? ' has-selection' : ''}`}
      role="region"
      aria-label="Interactive 3D Singapore Triage Map"
    >
      {webglFailed ? (
        <FallbackSingaporeSvg
          markers={markers}
          selectedCaseId={selectedCaseId}
          hub={hub}
          onSelectMarker={onSelectMarker}
        />
      ) : (
        <>
          <div ref={canvasHostRef} className="sg-map-canvas-host" />
          <div className="sg-map-overlay" aria-live="polite">
            {/* Subtle ambient Singapore HDB estate captions */}
            {landmarkTowns.map((town) => (
              <div
                key={town.id}
                ref={(el) => {
                  if (el) townNodesRef.current.set(town.id, el);
                  else townNodesRef.current.delete(town.id);
                }}
                className="sg-town-caption"
                aria-hidden="true"
              >
                {town.name}
              </div>
            ))}

            {/* Active AAC Hub "Little Red Dot" label */}
            <div ref={hubNodeRef} className="sg-hub-caption" aria-hidden="true">
              <span className="sg-hub-dot" />
              <span>{orgName?.trim() || hub.name}</span>
            </div>

            {/* Projected 2D-over-3D Senior SVG Markers */}
            {markers.map((marker) => (
              <div
                key={marker.item.caseId}
                ref={(el) => {
                  if (el) markerNodesRef.current.set(marker.item.caseId, el);
                  else markerNodesRef.current.delete(marker.item.caseId);
                }}
                className="sg-marker-anchor"
              >
                <SeniorMapMarker
                  marker={marker}
                  selected={selectedCaseId === marker.item.caseId}
                  dimmed={Boolean(selectedCaseId && selectedCaseId !== marker.item.caseId)}
                  onSelect={onSelectMarker}
                />
              </div>
            ))}
          </div>
        </>
      )}

      {/* Floating HUD controls (top-left filter pills, top-right view switcher & reset camera) */}
      {children}

      {/* Subtle bottom-left interaction legend */}
      <div className="sg-map-hint" aria-hidden="true">
        <span>Drag to orbit · Scroll to zoom · Click any senior to review</span>
      </div>
    </div>
  );
}
