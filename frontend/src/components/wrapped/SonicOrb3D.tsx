import { useEffect, useRef, useState } from "react";
import {
  ACESFilmicToneMapping,
  AdditiveBlending,
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  CylinderGeometry,
  DirectionalLight,
  EdgesGeometry,
  Group,
  IcosahedronGeometry,
  LineBasicMaterial,
  LineSegments,
  Material,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  PerspectiveCamera,
  PointLight,
  Points,
  PointsMaterial,
  Scene,
  TorusGeometry,
  WebGLRenderer,
} from "three";
import { usePlayerStore } from "../../store/playerStore";
import { OrbFallback } from "./OrbFallback";

interface SonicOrb3DProps {
  isActive?: boolean;
  isPlaying?: boolean;
  overdrive?: boolean;
  onInteractionChange?: (interacting: boolean) => void;
  onOverdriveUnlock?: () => void;
}

export default function SonicOrb3D({
  isActive = true,
  isPlaying: isPlayingProp,
  overdrive = false,
  onInteractionChange,
  onOverdriveUnlock,
}: SonicOrb3DProps) {
  const storeIsPlaying = usePlayerStore((s) => s.isPlaying);
  const isPlaying = isPlayingProp ?? storeIsPlaying;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const isActiveRef = useRef(isActive);
  const isPlayingRef = useRef(isPlaying);
  const overdriveRef = useRef(overdrive);
  const onInteractionChangeRef = useRef(onInteractionChange);
  const onOverdriveUnlockRef = useRef(onOverdriveUnlock);
  const syncLoopRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    onInteractionChangeRef.current = onInteractionChange;
  }, [onInteractionChange]);

  useEffect(() => {
    onOverdriveUnlockRef.current = onOverdriveUnlock;
  }, [onOverdriveUnlock]);

  useEffect(() => {
    overdriveRef.current = overdrive;
  }, [overdrive]);

  const [reducedMotion, setReducedMotion] = useState<boolean>(() => {
    if (typeof window === "undefined" || !window.matchMedia) return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });
  const [useFallback, setUseFallback] = useState(false);

  useEffect(() => {
    isActiveRef.current = isActive;
    syncLoopRef.current?.();
  }, [isActive]);

  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    setReducedMotion(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (reducedMotion || useFallback) return;
    const container = containerRef.current;
    if (!container) return;

    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({
        antialias: true,
        alpha: true,
        powerPreference: "high-performance",
      });
    } catch {
      setUseFallback(true);
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = false;
    renderer.toneMapping = ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;

    const canvas = renderer.domElement;
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.display = "block";
    canvas.style.touchAction = "none";
    container.appendChild(canvas);

    const scene = new Scene();
    const initialWidth = Math.max(container.clientWidth || 280, 1);
    const initialHeight = Math.max(container.clientHeight || 280, 1);
    const camera = new PerspectiveCamera(
      38,
      initialWidth / initialHeight,
      0.1,
      40,
    );
    camera.position.set(0, 0.08, 5.1);
    renderer.setSize(initialWidth, initialHeight, false);

    // Track every GPU resource for deterministic cleanup
    const geometries: BufferGeometry[] = [];
    const materials: Material[] = [];

    const trackGeo = <T extends BufferGeometry>(g: T): T => {
      geometries.push(g);
      return g;
    };
    const trackMat = <T extends Material>(m: T): T => {
      materials.push(m);
      return m;
    };

    // Lighting — zero shadow maps, tuned to SoulSync sp-green + purple + indigo
    const ambient = new AmbientLight(0xe4e4e7, 0.55);
    const sapphireRim = new DirectionalLight(0x1db954, 2.8);
    sapphireRim.position.set(-3.5, 3.0, 2.6);
    const violetRim = new DirectionalLight(0xa855f7, 2.5);
    violetRim.position.set(3.4, -2.5, 1.8);
    const emeraldBack = new PointLight(0x6366f1, 3.2, 14);
    emeraldBack.position.set(0.6, 2.4, -2.2);
    const specularKey = new DirectionalLight(0xffffff, 1.3);
    specularKey.position.set(1.4, 3.6, 4.0);
    scene.add(ambient, sapphireRim, violetRim, emeraldBack, specularKey);

    // Root Pivot Group (hover + touch drag target)
    const rootGroup = new Group();
    scene.add(rootGroup);

    // 1. Outer Faceted Iridescent Glass Orb (low-poly icosahedron)
    const shellGeo = trackGeo(new IcosahedronGeometry(1.06, 2));
    const shellMat = trackMat(
      new MeshPhysicalMaterial({
        color: 0xa5b4fc,
        metalness: 0.08,
        roughness: 0.1,
        clearcoat: 1.0,
        clearcoatRoughness: 0.08,
        iridescence: 1.0,
        iridescenceIOR: 1.38,
        iridescenceThicknessRange: [160, 520],
        flatShading: true,
        transparent: true,
        opacity: 0.34,
        depthWrite: false,
      }),
    );
    const shellMesh = new Mesh(shellGeo, shellMat);
    rootGroup.add(shellMesh);

    // 2. Crisp Facet Edge Lattice
    const edgesGeo = trackGeo(new EdgesGeometry(shellGeo, 8));
    const edgesMat = trackMat(
      new LineBasicMaterial({
        color: 0xe4e4e7,
        transparent: true,
        opacity: 0.2,
      }),
    );
    const edgesLines = new LineSegments(edgesGeo, edgesMat);
    rootGroup.add(edgesLines);

    // 3. Inner Sonic Vinyl Disc Assembly
    const vinylGroup = new Group();
    vinylGroup.rotation.set(0.46, 0.12, -0.22);
    rootGroup.add(vinylGroup);

    const discGeo = trackGeo(new CylinderGeometry(0.75, 0.75, 0.036, 48));
    const discMat = trackMat(
      new MeshStandardMaterial({
        color: 0x121216,
        metalness: 0.78,
        roughness: 0.24,
      }),
    );
    const discMesh = new Mesh(discGeo, discMat);
    vinylGroup.add(discMesh);

    const grooveRadii = [0.64, 0.5, 0.37];
    const grooveMat = trackMat(
      new MeshStandardMaterial({
        color: 0x52525b,
        metalness: 0.9,
        roughness: 0.18,
      }),
    );
    for (const r of grooveRadii) {
      const grooveGeo = trackGeo(new TorusGeometry(r, 0.0045, 8, 48));
      const groove = new Mesh(grooveGeo, grooveMat);
      groove.rotation.x = Math.PI / 2;
      groove.position.y = 0.019;
      vinylGroup.add(groove);
    }

    const labelGeo = trackGeo(new CylinderGeometry(0.22, 0.22, 0.044, 32));
    const labelMat = trackMat(
      new MeshStandardMaterial({
        color: 0x1db954,
        emissive: 0x1db954,
        emissiveIntensity: 0.45,
        metalness: 0.35,
        roughness: 0.22,
      }),
    );
    const labelMesh = new Mesh(labelGeo, labelMat);
    vinylGroup.add(labelMesh);

    const spindleGeo = trackGeo(new CylinderGeometry(0.038, 0.038, 0.052, 16));
    const spindleMat = trackMat(
      new MeshStandardMaterial({
        color: 0xf4f4f5,
        metalness: 0.85,
        roughness: 0.15,
      }),
    );
    const spindleMesh = new Mesh(spindleGeo, spindleMat);
    vinylGroup.add(spindleMesh);

    // 4. Inner Soft Luminous Core
    const coreGeo = trackGeo(new IcosahedronGeometry(0.32, 1));
    const coreMat = trackMat(
      new MeshBasicMaterial({
        color: 0x6366f1,
        transparent: true,
        opacity: 0.14,
        blending: AdditiveBlending,
        depthWrite: false,
      }),
    );
    const coreMesh = new Mesh(coreGeo, coreMat);
    rootGroup.add(coreMesh);

    // 5. Outer Reactive Rings
    const primaryRingGeo = trackGeo(new TorusGeometry(1.42, 0.014, 12, 76));
    const primaryRingMat = trackMat(
      new MeshStandardMaterial({
        color: 0xe4e4e7,
        emissive: 0x1db954,
        emissiveIntensity: 0.32,
        metalness: 0.85,
        roughness: 0.18,
      }),
    );
    const primaryRing = new Mesh(primaryRingGeo, primaryRingMat);
    primaryRing.rotation.set(1.18, -0.35, 0.12);
    rootGroup.add(primaryRing);

    const harmonicRingGeo = trackGeo(new TorusGeometry(1.62, 0.0075, 10, 64));
    const harmonicRingMat = trackMat(
      new MeshStandardMaterial({
        color: 0xc4b5fd,
        emissive: 0x8b5cf6,
        emissiveIntensity: 0.3,
        metalness: 0.72,
        roughness: 0.24,
        transparent: true,
        opacity: 0.78,
      }),
    );
    const harmonicRing = new Mesh(harmonicRingGeo, harmonicRingMat);
    harmonicRing.rotation.set(-1.12, 0.42, 0.25);
    rootGroup.add(harmonicRing);

    // 6. Lightweight Orbital Starlight Motes (32 vertices)
    const moteCount = 32;
    const motePositions = new Float32Array(moteCount * 3);
    for (let i = 0; i < moteCount; i++) {
      const angle = (i / moteCount) * Math.PI * 2;
      const radius = 1.34 + (i % 5) * 0.12;
      const yOffset = ((i % 7) - 3) * 0.18;
      motePositions[i * 3] = Math.cos(angle) * radius;
      motePositions[i * 3 + 1] = yOffset;
      motePositions[i * 3 + 2] = Math.sin(angle) * radius;
    }
    const motesGeo = trackGeo(new BufferGeometry());
    motesGeo.setAttribute("position", new BufferAttribute(motePositions, 3));
    const motesMat = trackMat(
      new PointsMaterial({
        size: 0.04,
        color: 0xe0e7ff,
        transparent: true,
        opacity: 0.6,
        blending: AdditiveBlending,
        depthWrite: false,
      }),
    );
    const motes = new Points(motesGeo, motesMat);
    rootGroup.add(motes);

    // Interaction & Spring State
    let isDragging = false;
    let lastPointerX = 0;
    let lastPointerY = 0;
    let hoverTargetX = 0;
    let hoverTargetY = 0;
    let hoverCurrX = 0;
    let hoverCurrY = 0;
    let dragRotX = 0.15;
    let dragRotY = 0.2;
    let velX = 0;
    let velY = 0;
    let cumulativeSpin = 0;
    let tapCount = 0;
    let lastTapTime = 0;
    let overdriveTriggered = overdriveRef.current;
    let currentScale = 1;
    let elapsed = 0;
    let lastTime = performance.now();
    let rafId: number | null = null;
    let mounted = true;
    let contextLost = false;

    const triggerOverdriveIfReady = () => {
      if (overdriveTriggered) return;
      overdriveTriggered = true;
      overdriveRef.current = true;
      onOverdriveUnlockRef.current?.();
    };

    const handlePointerDown = (e: PointerEvent) => {
      e.stopPropagation();
      isDragging = true;
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
      const now = performance.now();
      if (now - lastTapTime < 450) {
        tapCount += 1;
        if (tapCount >= 5) {
          triggerOverdriveIfReady();
        }
      } else {
        tapCount = 1;
      }
      lastTapTime = now;

      onInteractionChangeRef.current?.(true);
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        // Pointer capture may not be supported in all embedded views
      }
    };

    const handlePointerMove = (e: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        const ny = ((e.clientY - rect.top) / rect.height) * 2 - 1;
        hoverTargetY = nx * 0.28;
        hoverTargetX = ny * 0.22;
      }

      if (isDragging) {
        e.stopPropagation();
        const dx = e.clientX - lastPointerX;
        const dy = e.clientY - lastPointerY;
        lastPointerX = e.clientX;
        lastPointerY = e.clientY;

        velY = dx * 0.011;
        velX = dy * 0.009;
        dragRotY += velY;
        dragRotX = MathUtils.clamp(dragRotX + velX, -1.35, 1.35);

        cumulativeSpin += Math.abs(velY) + Math.abs(velX);
        if (cumulativeSpin >= 16) {
          triggerOverdriveIfReady();
        }
      }
    };

    const endDrag = (e: PointerEvent) => {
      if (!isDragging) return;
      e.stopPropagation();
      isDragging = false;
      onInteractionChangeRef.current?.(false);
      try {
        if (canvas.hasPointerCapture(e.pointerId)) {
          canvas.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore
      }
    };

    const handlePointerLeave = () => {
      hoverTargetX = 0;
      hoverTargetY = 0;
    };

    canvas.addEventListener("pointerdown", handlePointerDown);
    canvas.addEventListener("pointermove", handlePointerMove);
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);
    canvas.addEventListener("pointerleave", handlePointerLeave);

    const handleContextLost = (e: Event) => {
      e.preventDefault();
      contextLost = true;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      setUseFallback(true);
    };
    canvas.addEventListener("webglcontextlost", handleContextLost);

    // ResizeObserver for crisp layout across mobile & desktop
    const updateSize = () => {
      if (!container || contextLost) return;
      const w = Math.max(container.clientWidth, 1);
      const h = Math.max(container.clientHeight, 1);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(w, h, false);
    };

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(updateSize)
        : null;
    resizeObserver?.observe(container);
    window.addEventListener("resize", updateSize);

    const tick = (now: number) => {
      if (!mounted || !isActiveRef.current || document.hidden || contextLost) {
        rafId = null;
        return;
      }

      const dt = Math.min((now - lastTime) / 1000, 0.05);
      lastTime = now;
      elapsed += dt;

      const playing = isPlayingRef.current;
      const isOverdrive = overdriveRef.current;

      // Damped spring interpolation for hover & inertial spin
      const lerpAlpha = 1 - Math.exp(-8 * dt);
      hoverCurrX += (hoverTargetX - hoverCurrX) * lerpAlpha;
      hoverCurrY += (hoverTargetY - hoverCurrY) * lerpAlpha;

      if (!isDragging) {
        const damping = Math.pow(0.92, dt * 60);
        velX *= damping;
        velY *= damping;
        dragRotX = MathUtils.clamp(dragRotX + velX, -1.35, 1.35);
        dragRotY += velY + dt * (isOverdrive ? 0.85 : playing ? 0.42 : 0.22);
      }

      rootGroup.rotation.x = dragRotX + hoverCurrX;
      rootGroup.rotation.y = dragRotY + hoverCurrY;
      rootGroup.position.y = Math.sin(elapsed * 1.35) * 0.045;

      // Audio-reactive pulse vs idle breathing
      const targetScale =
        playing || isOverdrive
          ? 1 +
            Math.sin(elapsed * (isOverdrive ? 7.0 : 5.2)) * 0.036 +
            Math.sin(elapsed * 10.4) * 0.014
          : 1 + Math.sin(elapsed * 1.45) * 0.018;
      currentScale += (targetScale - currentScale) * (1 - Math.exp(-10 * dt));
      rootGroup.scale.setScalar(currentScale);

      // Inner vinyl spin & outer harmonic rings counter-orbit
      vinylGroup.rotation.y += dt * (isOverdrive ? 3.2 : playing ? 1.7 : 0.45);
      primaryRing.rotation.z += dt * (isOverdrive ? 1.1 : playing ? 0.55 : 0.22);
      harmonicRing.rotation.z -= dt * (isOverdrive ? 0.85 : playing ? 0.4 : 0.16);
      motes.rotation.y += dt * (isOverdrive ? 0.5 : 0.18);

      primaryRingMat.emissiveIntensity = isOverdrive
        ? 0.85 + Math.sin(elapsed * 6.5) * 0.25
        : playing
          ? 0.45 + Math.sin(elapsed * 5.2) * 0.18
          : 0.26;
      harmonicRingMat.emissiveIntensity = isOverdrive ? 0.8 : 0.3;
      labelMat.emissiveIntensity = isOverdrive
        ? 0.9
        : playing
          ? 0.58 + Math.sin(elapsed * 5.2) * 0.2
          : 0.36;

      renderer.render(scene, camera);
      rafId = requestAnimationFrame(tick);
    };

    const syncLoop = () => {
      const shouldRun =
        mounted && isActiveRef.current && !document.hidden && !contextLost;
      if (shouldRun && rafId === null) {
        lastTime = performance.now();
        rafId = requestAnimationFrame(tick);
      } else if (!shouldRun && rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    syncLoopRef.current = syncLoop;
    document.addEventListener("visibilitychange", syncLoop);
    syncLoop();

    return () => {
      mounted = false;
      syncLoopRef.current = null;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      document.removeEventListener("visibilitychange", syncLoop);
      window.removeEventListener("resize", updateSize);
      resizeObserver?.disconnect();

      canvas.removeEventListener("pointerdown", handlePointerDown);
      canvas.removeEventListener("pointermove", handlePointerMove);
      canvas.removeEventListener("pointerup", endDrag);
      canvas.removeEventListener("pointercancel", endDrag);
      canvas.removeEventListener("pointerleave", handlePointerLeave);
      canvas.removeEventListener("webglcontextlost", handleContextLost);

      for (const geo of geometries) geo.dispose();
      for (const mat of materials) mat.dispose();
      renderer.dispose();
      if (canvas.parentElement === container) {
        container.removeChild(canvas);
      }
    };
  }, [reducedMotion, useFallback]);

  if (reducedMotion || useFallback) {
    return (
      <OrbFallback
        isPlaying={isPlaying}
        reducedMotion={reducedMotion}
        className="w-64 h-64 sm:w-72 sm:h-72"
      />
    );
  }

  return (
    <div
      ref={containerRef}
      data-interactive="true"
      data-orb="true"
      onClick={(e) => e.stopPropagation()}
      className="w-56 h-56 sm:w-72 sm:h-72 cursor-grab active:cursor-grabbing select-none touch-none"
      aria-label="Interactive 3D Sonic Glass Orb — drag to rotate"
    />
  );
}
