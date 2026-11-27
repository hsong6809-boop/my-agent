import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

export type ViewName = "side" | "front" | "top";

type MaterialKey =
  | "coral"
  | "coralLight"
  | "tire"
  | "metal"
  | "dark"
  | "feather"
  | "cream"
  | "yellow"
  | "orange"
  | "beak"
  | "red"
  | "redDark"
  | "white"
  | "leaf"
  | "leafLight"
  | "trunk"
  | "road"
  | "grass";

interface LegRig {
  hip: THREE.Vector3;
  side: number;
  phase: number;
  thigh: THREE.Mesh;
  shin: THREE.Mesh;
  knee: THREE.Mesh;
  foot: THREE.Group;
}

interface ScarfTail {
  side: number;
  segments: THREE.Mesh[];
}

interface MovingProp {
  object: THREE.Object3D;
  baseX: number;
  factor: number;
  span: number;
}

interface DustParticle {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  offset: number;
  z: number;
}

const UP = new THREE.Vector3(0, 1, 0);

function addMesh<G extends THREE.BufferGeometry, M extends THREE.Material>(
  parent: THREE.Object3D,
  geometry: G,
  material: M,
  position = new THREE.Vector3(),
  scale = new THREE.Vector3(1, 1, 1),
): THREE.Mesh<G, M> {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.copy(position);
  mesh.scale.copy(scale);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

function ellipsoid(
  parent: THREE.Object3D,
  material: THREE.Material,
  position: THREE.Vector3,
  scale: THREE.Vector3,
  radius = 1,
  segments = 14,
): THREE.Mesh {
  return addMesh(
    parent,
    new THREE.SphereGeometry(radius, segments, Math.max(8, Math.round(segments * 0.65))),
    material,
    position,
    scale,
  );
}

function createBone(parent: THREE.Object3D, material: THREE.Material, radius: number): THREE.Mesh {
  return addMesh(parent, new THREE.CylinderGeometry(radius, radius, 1, 8), material);
}

function placeBone(mesh: THREE.Mesh, start: THREE.Vector3, end: THREE.Vector3): void {
  const direction = new THREE.Vector3().subVectors(end, start);
  const length = direction.length();
  mesh.position.copy(start).add(end).multiplyScalar(0.5);
  mesh.quaternion.setFromUnitVectors(UP, direction.normalize());
  mesh.scale.set(1, length, 1);
}

function addTube(
  parent: THREE.Object3D,
  start: THREE.Vector3,
  end: THREE.Vector3,
  radius: number,
  material: THREE.Material,
): THREE.Mesh {
  const mesh = createBone(parent, material, radius);
  placeBone(mesh, start, end);
  return mesh;
}

function createBeakGeometry(): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(
      [
        0.28, 0.15, -0.22,
        0.28, 0.15, 0.22,
        0.28, -0.1, -0.18,
        0.28, -0.1, 0.18,
        1.5, -0.02, 0,
      ],
      3,
    ),
  );
  geometry.setIndex([
    0, 1, 4,
    2, 4, 3,
    0, 4, 2,
    1, 3, 4,
    0, 3, 1,
    0, 2, 3,
  ]);
  geometry.computeVertexNormals();
  return geometry;
}

function wrap(value: number, min: number, max: number): number {
  const span = max - min;
  return ((((value - min) % span) + span) % span) + min;
}

function seeded(seed: number): number {
  const value = Math.sin(seed * 127.1 + 311.7) * 43758.5453;
  return value - Math.floor(value);
}

export class PelicanScene {
  private readonly container: HTMLElement;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(38, 1, 0.1, 120);
  private readonly renderer: THREE.WebGLRenderer;
  private readonly controls: OrbitControls;
  private readonly resizeObserver: ResizeObserver;
  private readonly materials = {} as Record<MaterialKey, THREE.MeshStandardMaterial>;
  private readonly wheels: THREE.Group[] = [];
  private readonly legs: LegRig[] = [];
  private readonly scarfTails: ScarfTail[] = [];
  private readonly movingProps: MovingProp[] = [];
  private readonly laneDashes: { mesh: THREE.Mesh; baseX: number }[] = [];
  private readonly dust: DustParticle[] = [];
  private readonly eyeGroups: THREE.Group[] = [];
  private readonly wingBones: { upper: THREE.Mesh; lower: THREE.Mesh; side: number }[] = [];
  private readonly tailFeathers: THREE.Mesh[] = [];
  private readonly ride = new THREE.Group();
  private readonly bird = new THREE.Group();
  private readonly neckPivot = new THREE.Group();
  private readonly head = new THREE.Group();
  private readonly crank = new THREE.Group();
  private pouch!: THREE.Mesh;
  private readonly shadow: THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial>;
  private frameId = 0;
  private lastTime = performance.now();
  private elapsed = 0;
  private travel = 0;
  private playing = true;
  private speed = 1;
  private cameraGoal: THREE.Vector3 | null = null;
  private targetGoal: THREE.Vector3 | null = null;
  private disposed = false;

  constructor(container: HTMLElement) {
    this.container = container;
    this.createMaterials();
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.12;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.domElement.setAttribute("aria-label", "3D 鹈鹕骑车场景，可拖拽旋转和滚轮缩放");
    this.renderer.domElement.setAttribute("role", "img");
    container.appendChild(this.renderer.domElement);

    this.camera.position.set(8.7, 5.1, 10.6);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 2.25, 0);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.065;
    this.controls.enablePan = false;
    this.controls.minDistance = 6.2;
    this.controls.maxDistance = 21;
    this.controls.minPolarAngle = 0.22;
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.controls.addEventListener("start", () => {
      this.cameraGoal = null;
      this.targetGoal = null;
      document.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((button) => {
        button.classList.remove("active");
      });
    });

    this.addLights();
    this.buildEnvironment();
    this.pouch = this.buildRide();
    this.shadow = this.buildShadow();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    this.animate = this.animate.bind(this);
    this.frameId = requestAnimationFrame(this.animate);
  }

  private createMaterials(): void {
    const standard = (color: number, roughness = 0.72, metalness = 0) =>
      new THREE.MeshStandardMaterial({ color, roughness, metalness, flatShading: true });

    this.materials.coral = standard(0xef6b5c, 0.42, 0.12);
    this.materials.coralLight = standard(0xff9a7e, 0.5, 0.05);
    this.materials.tire = standard(0x20383d, 0.88);
    this.materials.metal = standard(0xc8d8d3, 0.32, 0.65);
    this.materials.dark = standard(0x25464b, 0.62, 0.12);
    this.materials.feather = standard(0xf8f5e8, 0.88);
    this.materials.cream = standard(0xe7ead8, 0.92);
    this.materials.yellow = standard(0xffcf58, 0.5);
    this.materials.orange = standard(0xe89343, 0.68);
    this.materials.beak = standard(0xffad4f, 0.58);
    this.materials.red = standard(0xe9534f, 0.62);
    this.materials.redDark = standard(0xb93d42, 0.68);
    this.materials.white = standard(0xffffff, 0.5);
    this.materials.leaf = standard(0x4f9873, 0.95);
    this.materials.leafLight = standard(0x79b783, 0.95);
    this.materials.trunk = standard(0x8e684d, 0.96);
    this.materials.road = standard(0x50666a, 0.96);
    this.materials.grass = standard(0x9bc58b, 1);
  }

  private addLights(): void {
    const hemisphere = new THREE.HemisphereLight(0xe9fbff, 0x6f9168, 2.5);
    this.scene.add(hemisphere);

    const sun = new THREE.DirectionalLight(0xfff0cb, 3.6);
    sun.position.set(-5, 10, 7);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -13;
    sun.shadow.camera.right = 13;
    sun.shadow.camera.top = 13;
    sun.shadow.camera.bottom = -13;
    sun.shadow.camera.near = 0.5;
    sun.shadow.camera.far = 35;
    sun.shadow.bias = -0.00035;
    sun.shadow.normalBias = 0.025;
    this.scene.add(sun);
    this.scene.add(sun.target);

    const fill = new THREE.DirectionalLight(0xbde8ed, 1.15);
    fill.position.set(7, 5, -8);
    this.scene.add(fill);
  }

  private buildEnvironment(): void {
    const ground = addMesh(
      this.scene,
      new THREE.PlaneGeometry(110, 110),
      this.materials.grass,
      new THREE.Vector3(0, -0.09, 0),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.castShadow = false;

    const road = addMesh(
      this.scene,
      new THREE.BoxGeometry(100, 0.1, 5.8),
      this.materials.road,
      new THREE.Vector3(0, -0.045, 0),
    );
    road.castShadow = false;

    const shoulderMaterial = new THREE.MeshStandardMaterial({
      color: 0xf4e7b9,
      roughness: 0.9,
      flatShading: true,
    });
    for (const z of [-3.04, 3.04]) {
      const shoulder = addMesh(
        this.scene,
        new THREE.BoxGeometry(100, 0.025, 0.16),
        shoulderMaterial,
        new THREE.Vector3(0, 0.015, z),
      );
      shoulder.castShadow = false;
    }

    const dashMaterial = new THREE.MeshStandardMaterial({
      color: 0xffe8a0,
      roughness: 0.8,
      flatShading: true,
    });
    for (let i = 0; i < 28; i += 1) {
      for (const z of [-1.52, 1.52]) {
        const baseX = -44 + i * 3.25;
        const dash = addMesh(
          this.scene,
          new THREE.BoxGeometry(1.35, 0.025, 0.085),
          dashMaterial,
          new THREE.Vector3(baseX, 0.025, z),
        );
        dash.castShadow = false;
        this.laneDashes.push({ mesh: dash, baseX });
      }
    }

    for (let i = 0; i < 28; i += 1) {
      const side = i % 2 === 0 ? 1 : -1;
      const baseX = -36 + seeded(i + 2) * 72;
      const scale = 0.75 + seeded(i + 20) * 0.75;
      const tree = this.createTree(scale, i);
      tree.position.set(baseX, 0, side * (4.7 + seeded(i + 40) * 5.2));
      tree.rotation.y = seeded(i + 60) * Math.PI;
      this.scene.add(tree);
      this.movingProps.push({ object: tree, baseX, factor: 1, span: 74 });
    }

    for (let i = 0; i < 22; i += 1) {
      const side = i % 2 === 0 ? 1 : -1;
      const baseX = -36 + seeded(i + 100) * 72;
      const rock = addMesh(
        this.scene,
        new THREE.DodecahedronGeometry(0.22 + seeded(i + 120) * 0.28, 0),
        i % 3 === 0 ? this.materials.cream : this.materials.leafLight,
        new THREE.Vector3(baseX, 0.12, side * (3.7 + seeded(i + 140) * 4.8)),
        new THREE.Vector3(1.4, 0.65, 1),
      );
      rock.rotation.set(seeded(i + 160), seeded(i + 180) * Math.PI, 0);
      this.movingProps.push({ object: rock, baseX, factor: 1, span: 74 });
    }

    for (let i = 0; i < 12; i += 1) {
      const baseX = -42 + i * 7.5;
      const hill = addMesh(
        this.scene,
        new THREE.ConeGeometry(4.5 + seeded(i + 200) * 2.5, 3.4 + seeded(i + 220) * 2.2, 5),
        i % 2 === 0 ? this.materials.leaf : this.materials.leafLight,
        new THREE.Vector3(baseX, 1.05, -19 - seeded(i + 240) * 8),
        new THREE.Vector3(1.4, 1, 0.75),
      );
      hill.rotation.y = seeded(i + 260) * Math.PI;
      hill.castShadow = false;
      this.movingProps.push({ object: hill, baseX, factor: 0.12, span: 92 });
    }

    for (let i = 0; i < 9; i += 1) {
      const baseX = -35 + seeded(i + 300) * 70;
      const cloud = this.createCloud(0.8 + seeded(i + 320) * 0.7);
      cloud.position.set(baseX, 7.5 + seeded(i + 340) * 3.4, -13 + seeded(i + 360) * 19);
      this.scene.add(cloud);
      this.movingProps.push({ object: cloud, baseX, factor: 0.045, span: 74 });
    }

    const sunGroup = new THREE.Group();
    sunGroup.position.set(-13, 11, -23);
    addMesh(
      sunGroup,
      new THREE.SphereGeometry(2.1, 20, 14),
      new THREE.MeshBasicMaterial({ color: 0xffe59a }),
    );
    const halo = addMesh(
      sunGroup,
      new THREE.SphereGeometry(2.75, 20, 14),
      new THREE.MeshBasicMaterial({
        color: 0xffefbd,
        transparent: true,
        opacity: 0.16,
        depthWrite: false,
      }),
    );
    halo.castShadow = false;
    this.scene.add(sunGroup);

    for (let i = 0; i < 14; i += 1) {
      const material = new THREE.MeshBasicMaterial({
        color: 0xd8c79c,
        transparent: true,
        opacity: 0,
        depthWrite: false,
      });
      const mesh = addMesh(this.scene, new THREE.DodecahedronGeometry(0.09, 0), material);
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      this.dust.push({
        mesh,
        offset: i / 14,
        z: (seeded(i + 400) - 0.5) * 1.1,
      });
    }
  }

  private createTree(scale: number, variant: number): THREE.Group {
    const tree = new THREE.Group();
    tree.scale.setScalar(scale);
    addMesh(
      tree,
      new THREE.CylinderGeometry(0.13, 0.2, 1.8, 6),
      this.materials.trunk,
      new THREE.Vector3(0, 0.9, 0),
    );
    const leafMaterial = variant % 3 === 0 ? this.materials.leafLight : this.materials.leaf;
    addMesh(
      tree,
      new THREE.ConeGeometry(0.95, 1.8, 7),
      leafMaterial,
      new THREE.Vector3(0, 2.05, 0),
    );
    addMesh(
      tree,
      new THREE.ConeGeometry(0.72, 1.55, 7),
      leafMaterial,
      new THREE.Vector3(0, 2.85, 0),
    );
    addMesh(
      tree,
      new THREE.ConeGeometry(0.46, 1.2, 7),
      leafMaterial,
      new THREE.Vector3(0, 3.55, 0),
    );
    return tree;
  }

  private createCloud(scale: number): THREE.Group {
    const cloud = new THREE.Group();
    cloud.scale.setScalar(scale);
    const material = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 1,
      flatShading: true,
      transparent: true,
      opacity: 0.88,
    });
    ellipsoid(cloud, material, new THREE.Vector3(-0.8, 0, 0), new THREE.Vector3(0.9, 0.48, 0.55), 1, 10);
    ellipsoid(cloud, material, new THREE.Vector3(0, 0.2, 0), new THREE.Vector3(1.05, 0.7, 0.65), 1, 10);
    ellipsoid(cloud, material, new THREE.Vector3(0.9, 0.02, 0), new THREE.Vector3(0.85, 0.5, 0.55), 1, 10);
    cloud.traverse((object) => {
      if (object instanceof THREE.Mesh) object.castShadow = false;
    });
    return cloud;
  }

  private buildRide(): THREE.Mesh {
    this.scene.add(this.ride);
    this.ride.add(this.bird);

    const rear = new THREE.Vector3(-1.5, 1, 0);
    const front = new THREE.Vector3(1.5, 1, 0);
    const bottom = new THREE.Vector3(0, 1.08, 0);
    const seat = new THREE.Vector3(-0.58, 2.08, 0);
    const headTube = new THREE.Vector3(0.96, 1.96, 0);

    for (const x of [-1.5, 1.5]) this.createWheel(x);

    const frameTubes: [THREE.Vector3, THREE.Vector3, number][] = [
      [rear, seat, 0.07],
      [seat, bottom, 0.075],
      [bottom, rear, 0.07],
      [seat, headTube, 0.075],
      [headTube, bottom, 0.08],
      [headTube, front, 0.065],
    ];
    frameTubes.forEach(([start, end, radius]) => addTube(this.ride, start, end, radius, this.materials.coral));

    for (const z of [-0.11, 0.11]) {
      addTube(
        this.ride,
        new THREE.Vector3(0.96, 1.96, z),
        new THREE.Vector3(1.5, 1, z),
        0.045,
        this.materials.coralLight,
      );
      addTube(
        this.ride,
        new THREE.Vector3(-1.5, 1.08, z),
        new THREE.Vector3(0, 1.2, z),
        0.018,
        this.materials.dark,
      );
      addTube(
        this.ride,
        new THREE.Vector3(-1.5, 0.94, z),
        new THREE.Vector3(0, 0.96, z),
        0.018,
        this.materials.dark,
      );
    }

    for (const x of [-1.5, 1.5]) {
      const fender = addMesh(
        this.ride,
        new THREE.TorusGeometry(1.055, 0.035, 6, 28, Math.PI),
        this.materials.coralLight,
        new THREE.Vector3(x, 1, 0),
      );
      fender.castShadow = false;
    }

    addTube(
      this.ride,
      new THREE.Vector3(-0.58, 2.08, 0),
      new THREE.Vector3(-0.64, 2.27, 0),
      0.055,
      this.materials.metal,
    );
    const saddle = ellipsoid(
      this.ride,
      this.materials.dark,
      new THREE.Vector3(-0.67, 2.3, 0),
      new THREE.Vector3(0.42, 0.11, 0.3),
      1,
      12,
    );
    saddle.rotation.z = -0.04;

    addTube(
      this.ride,
      headTube,
      new THREE.Vector3(1.04, 2.46, 0),
      0.055,
      this.materials.metal,
    );
    addTube(
      this.ride,
      new THREE.Vector3(1.04, 2.46, -0.58),
      new THREE.Vector3(1.04, 2.46, 0.58),
      0.045,
      this.materials.metal,
    );
    for (const z of [-0.58, 0.58]) {
      addTube(
        this.ride,
        new THREE.Vector3(1.04, 2.46, z),
        new THREE.Vector3(1.19, 2.43, z),
        0.065,
        this.materials.dark,
      );
    }

    this.crank.position.set(0, 1.08, 0);
    this.ride.add(this.crank);
    addMesh(
      this.crank,
      new THREE.TorusGeometry(0.27, 0.035, 6, 22),
      this.materials.metal,
    );
    addTube(
      this.crank,
      new THREE.Vector3(-0.37, 0, 0),
      new THREE.Vector3(0.37, 0, 0),
      0.035,
      this.materials.dark,
    );
    ellipsoid(this.crank, this.materials.yellow, new THREE.Vector3(), new THREE.Vector3(0.09, 0.09, 0.12), 1, 10);

    this.buildBird();
    this.buildLegs();
    return this.pouch;
  }

  private createWheel(x: number): void {
    const wheel = new THREE.Group();
    wheel.position.set(x, 1, 0);
    this.ride.add(wheel);
    this.wheels.push(wheel);

    addMesh(wheel, new THREE.TorusGeometry(0.93, 0.09, 8, 36), this.materials.tire);
    const rim = addMesh(wheel, new THREE.TorusGeometry(0.83, 0.026, 6, 36), this.materials.metal);
    rim.castShadow = false;
    const hub = addMesh(
      wheel,
      new THREE.CylinderGeometry(0.09, 0.09, 0.3, 10),
      this.materials.yellow,
    );
    hub.rotation.x = Math.PI / 2;

    for (let i = 0; i < 12; i += 1) {
      const angle = (i / 12) * Math.PI * 2;
      const spoke = addTube(
        wheel,
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(Math.cos(angle) * 0.82, Math.sin(angle) * 0.82, 0),
        0.011,
        this.materials.metal,
      );
      spoke.castShadow = false;
    }
  }

  private buildBird(): void {
    const body = ellipsoid(
      this.bird,
      this.materials.feather,
      new THREE.Vector3(-0.55, 2.95, 0),
      new THREE.Vector3(0.84, 1.02, 0.64),
      1,
      16,
    );
    body.rotation.z = -0.12;

    for (const side of [-1, 1]) {
      const patch = ellipsoid(
        this.bird,
        this.materials.cream,
        new THREE.Vector3(-0.34, 2.83, side * 0.53),
        new THREE.Vector3(0.46, 0.66, 0.11),
        1,
        12,
      );
      patch.rotation.z = -0.16;
    }

    for (let i = 0; i < 3; i += 1) {
      const feather = addMesh(
        this.bird,
        new THREE.ConeGeometry(0.17, 0.78 - i * 0.08, 5),
        i === 1 ? this.materials.cream : this.materials.feather,
        new THREE.Vector3(-1.28 - i * 0.06, 2.92 + (i - 1) * 0.16, (i - 1) * 0.16),
      );
      feather.rotation.z = Math.PI / 2 + (i - 1) * 0.1;
      this.tailFeathers.push(feather);
    }

    this.neckPivot.position.set(-0.03, 3.27, 0);
    this.bird.add(this.neckPivot);
    const neckSegments = [
      { position: new THREE.Vector3(0.07, 0.23, 0), scale: new THREE.Vector3(0.34, 0.43, 0.33) },
      { position: new THREE.Vector3(0.2, 0.55, 0), scale: new THREE.Vector3(0.28, 0.42, 0.28) },
      { position: new THREE.Vector3(0.32, 0.82, 0), scale: new THREE.Vector3(0.24, 0.34, 0.24) },
    ];
    neckSegments.forEach((segment, index) => {
      const mesh = ellipsoid(this.neckPivot, this.materials.feather, segment.position, segment.scale, 1, 12);
      mesh.rotation.z = -0.22 + index * 0.04;
    });

    this.head.position.set(0.37, 1.02, 0);
    this.neckPivot.add(this.head);
    ellipsoid(
      this.head,
      this.materials.feather,
      new THREE.Vector3(),
      new THREE.Vector3(0.49, 0.46, 0.43),
      1,
      16,
    );

    for (const side of [-1, 1]) this.createEye(side);

    addMesh(this.head, createBeakGeometry(), this.materials.beak);
    this.pouch = ellipsoid(
      this.head,
      this.materials.yellow,
      new THREE.Vector3(0.8, -0.22, 0),
      new THREE.Vector3(0.64, 0.27, 0.24),
      1,
      14,
    );
    this.pouch.rotation.z = -0.04;
    addTube(
      this.head,
      new THREE.Vector3(0.3, -0.1, 0.2),
      new THREE.Vector3(1.42, -0.035, 0.02),
      0.018,
      this.materials.orange,
    );

    const helmet = addMesh(
      this.head,
      new THREE.SphereGeometry(0.52, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2),
      this.materials.yellow,
      new THREE.Vector3(-0.03, 0.3, 0),
      new THREE.Vector3(1.04, 0.82, 0.98),
    );
    helmet.rotation.z = -0.06;
    const helmetRim = addMesh(
      this.head,
      new THREE.TorusGeometry(0.49, 0.04, 6, 24),
      this.materials.orange,
      new THREE.Vector3(-0.03, 0.31, 0),
    );
    helmetRim.rotation.x = Math.PI / 2;
    for (const side of [-1, 1]) {
      addTube(
        this.head,
        new THREE.Vector3(-0.27, 0.31, side * 0.32),
        new THREE.Vector3(-0.13, -0.31, side * 0.27),
        0.022,
        this.materials.dark,
      );
    }

    const collar = addMesh(
      this.neckPivot,
      new THREE.TorusGeometry(0.3, 0.085, 7, 22),
      this.materials.red,
      new THREE.Vector3(0.13, 0.55, 0),
    );
    collar.rotation.x = Math.PI / 2;
    for (const side of [-1, 1]) this.createScarfTail(side);

    for (const side of [-1, 1]) {
      const upper = createBone(this.bird, this.materials.feather, 0.19);
      const lower = createBone(this.bird, this.materials.cream, 0.135);
      this.wingBones.push({ upper, lower, side });
      for (let i = 0; i < 3; i += 1) {
        const tip = ellipsoid(
          this.bird,
          this.materials.feather,
          new THREE.Vector3(1.02 + i * 0.04, 2.43 - i * 0.045, side * (0.48 + i * 0.035)),
          new THREE.Vector3(0.24, 0.055, 0.06),
          1,
          8,
        );
        tip.rotation.z = -0.18;
      }
    }
  }

  private createEye(side: number): void {
    const eye = new THREE.Group();
    eye.position.set(0.2, 0.1, side * 0.37);
    this.head.add(eye);
    ellipsoid(eye, this.materials.white, new THREE.Vector3(), new THREE.Vector3(0.115, 0.13, 0.065), 1, 10);
    ellipsoid(
      eye,
      this.materials.dark,
      new THREE.Vector3(0.025, 0.005, side * 0.058),
      new THREE.Vector3(0.052, 0.062, 0.032),
      1,
      10,
    );
    ellipsoid(
      eye,
      this.materials.white,
      new THREE.Vector3(0.04, 0.028, side * 0.084),
      new THREE.Vector3(0.016, 0.018, 0.012),
      1,
      8,
    );
    this.eyeGroups.push(eye);
  }

  private createScarfTail(side: number): void {
    const segments: THREE.Mesh[] = [];
    for (let i = 0; i < 5; i += 1) {
      segments.push(createBone(this.neckPivot, i % 2 === 0 ? this.materials.red : this.materials.redDark, 0.085 - i * 0.008));
    }
    this.scarfTails.push({ side, segments });
  }

  private buildLegs(): void {
    for (const side of [-1, 1]) {
      const thigh = createBone(this.ride, this.materials.orange, 0.078);
      const shin = createBone(this.ride, this.materials.orange, 0.065);
      const knee = ellipsoid(
        this.ride,
        this.materials.orange,
        new THREE.Vector3(),
        new THREE.Vector3(0.095, 0.095, 0.095),
        1,
        10,
      );
      const foot = new THREE.Group();
      this.ride.add(foot);
      ellipsoid(
        foot,
        this.materials.orange,
        new THREE.Vector3(0.07, 0, 0),
        new THREE.Vector3(0.24, 0.065, 0.15),
        1,
        10,
      );
      for (let i = 0; i < 3; i += 1) {
        const toe = addMesh(
          foot,
          new THREE.ConeGeometry(0.052, 0.29, 4),
          this.materials.orange,
          new THREE.Vector3(0.25, -0.005, (i - 1) * 0.085),
        );
        toe.rotation.z = -Math.PI / 2;
        toe.rotation.x = (i - 1) * 0.18;
      }
      const pedal = addMesh(
        foot,
        new THREE.BoxGeometry(0.38, 0.055, 0.2),
        this.materials.dark,
        new THREE.Vector3(0, -0.095, 0),
      );
      pedal.castShadow = false;
      this.legs.push({
        hip: new THREE.Vector3(-0.47, 2.28, side * 0.28),
        side,
        phase: side === 1 ? 0 : Math.PI,
        thigh,
        shin,
        knee,
        foot,
      });
    }
  }

  private buildShadow(): THREE.Mesh<THREE.CircleGeometry, THREE.MeshBasicMaterial> {
    const material = new THREE.MeshBasicMaterial({
      color: 0x203f40,
      transparent: true,
      opacity: 0.17,
      depthWrite: false,
    });
    const shadow = addMesh(
      this.scene,
      new THREE.CircleGeometry(2.25, 40),
      material,
      new THREE.Vector3(-0.1, 0.035, 0),
      new THREE.Vector3(1.2, 0.42, 1),
    );
    shadow.rotation.x = -Math.PI / 2;
    shadow.castShadow = false;
    shadow.receiveShadow = false;
    return shadow;
  }

  setPlaying(playing: boolean): void {
    this.playing = playing;
  }

  setSpeed(speed: number): void {
    this.speed = THREE.MathUtils.clamp(speed, 0.35, 2);
  }

  setView(view: ViewName): void {
    const views: Record<ViewName, { position: THREE.Vector3; target: THREE.Vector3 }> = {
      side: {
        position: new THREE.Vector3(0.15, 3.65, 11.8),
        target: new THREE.Vector3(0, 2.35, 0),
      },
      front: {
        position: new THREE.Vector3(8.7, 5.1, 10.6),
        target: new THREE.Vector3(0, 2.25, 0),
      },
      top: {
        position: new THREE.Vector3(5.8, 11.5, 7.4),
        target: new THREE.Vector3(0, 1.45, 0),
      },
    };
    this.cameraGoal = views[view].position;
    this.targetGoal = views[view].target;
  }

  private updateLegs(): void {
    const angleBase = -this.elapsed * 4.2;
    for (const leg of this.legs) {
      const angle = angleBase + leg.phase;
      const foot = new THREE.Vector3(
        Math.cos(angle) * 0.37,
        1.08 + Math.sin(angle) * 0.37,
        leg.side * 0.34,
      );
      const hip = leg.hip.clone();
      const delta = foot.clone().sub(hip);
      const distance = THREE.MathUtils.clamp(delta.length(), 0.15, 1.76);
      const direction = delta.normalize();
      const upperLength = 0.9;
      const lowerLength = 0.9;
      const along = (upperLength ** 2 - lowerLength ** 2 + distance ** 2) / (2 * distance);
      const height = Math.sqrt(Math.max(0, upperLength ** 2 - along ** 2));
      const perpendicular = new THREE.Vector3(-direction.y, direction.x, 0).normalize();
      const knee = hip
        .clone()
        .add(direction.multiplyScalar(along))
        .add(perpendicular.multiplyScalar(height));

      placeBone(leg.thigh, hip, knee);
      placeBone(leg.shin, knee, foot);
      leg.knee.position.copy(knee);
      leg.foot.position.copy(foot).add(new THREE.Vector3(0, 0.055, 0));
      leg.foot.rotation.z = -0.06 + Math.sin(angle) * 0.08;
      leg.foot.rotation.y = leg.side * 0.04;
    }
  }

  private updateScarf(): void {
    const time = this.elapsed;
    for (const tail of this.scarfTails) {
      const points: THREE.Vector3[] = [];
      for (let i = 0; i <= tail.segments.length; i += 1) {
        const strength = i / tail.segments.length;
        points.push(
          new THREE.Vector3(
            0.02 - i * 0.28,
            0.56 - i * 0.035 + Math.sin(time * 6.2 - i * 0.85) * 0.075 * strength,
            tail.side * (0.1 + Math.sin(time * 4.6 - i * 0.7) * 0.055 * strength),
          ),
        );
      }
      tail.segments.forEach((segment, index) => placeBone(segment, points[index], points[index + 1]));
    }
  }

  private updateWings(): void {
    const time = this.elapsed;
    for (const wing of this.wingBones) {
      const shoulder = new THREE.Vector3(-0.35, 3.17, wing.side * 0.49);
      const elbow = new THREE.Vector3(
        0.28,
        2.72 + Math.sin(time * 4.2 + wing.side) * 0.025,
        wing.side * 0.57,
      );
      const hand = new THREE.Vector3(1.08, 2.44, wing.side * 0.52);
      placeBone(wing.upper, shoulder, elbow);
      placeBone(wing.lower, elbow, hand);
    }
  }

  private updateBlink(): void {
    const phase = this.elapsed % 5.4;
    let openness = 1;
    if (phase > 5.08 && phase < 5.32) {
      openness = Math.max(0.07, Math.abs((phase - 5.2) / 0.12));
    }
    this.eyeGroups.forEach((eye) => {
      eye.scale.y = openness;
    });
  }

  private updateEnvironment(): void {
    this.laneDashes.forEach(({ mesh, baseX }) => {
      mesh.position.x = wrap(baseX - this.travel, -46, 45);
    });
    this.movingProps.forEach(({ object, baseX, factor, span }) => {
      object.position.x = wrap(baseX - this.travel * factor, -span / 2, span / 2);
    });
    this.dust.forEach((particle) => {
      const phase = (this.elapsed * 1.35 + particle.offset) % 1;
      particle.mesh.position.set(
        -1.7 - phase * 2.5,
        0.13 + Math.sin(phase * Math.PI) * 0.42,
        particle.z,
      );
      const scale = 0.45 + phase * 1.5;
      particle.mesh.scale.setScalar(scale);
      particle.mesh.material.opacity = (1 - phase) * 0.24;
    });
  }

  private resize(): void {
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  private animate(now: number): void {
    if (this.disposed) return;
    const realDelta = Math.min((now - this.lastTime) / 1000, 0.05);
    this.lastTime = now;
    const delta = this.playing ? realDelta * this.speed : 0;
    this.elapsed += delta;
    this.travel += delta * 3.6;
    const time = this.elapsed;

    this.wheels.forEach((wheel) => {
      wheel.rotation.z = -time * 4.2;
    });
    this.crank.rotation.z = -time * 4.2;
    this.ride.position.y = Math.sin(time * 8.4) * 0.018;
    this.ride.rotation.z = Math.sin(time * 4.2) * 0.004;
    this.bird.position.y = Math.sin(time * 8.4 + 0.45) * 0.022;
    this.neckPivot.rotation.z = Math.sin(time * 2.15) * 0.035 + Math.sin(time * 8.4) * 0.006;
    this.head.rotation.z = Math.sin(time * 2.15 + 0.5) * 0.018;
    this.pouch.scale.y = 0.27 * (1 + Math.sin(time * 2.15) * 0.055);
    this.tailFeathers.forEach((feather, index) => {
      feather.rotation.y = Math.sin(time * 4.2 + index * 0.5) * 0.08;
    });
    this.shadow.scale.x = 1.2 + Math.sin(time * 8.4) * 0.018;
    this.shadow.material.opacity = 0.17 + Math.sin(time * 8.4) * 0.012;

    this.updateLegs();
    this.updateScarf();
    this.updateWings();
    this.updateBlink();
    this.updateEnvironment();

    if (this.cameraGoal && this.targetGoal) {
      const blend = 1 - Math.exp(-realDelta * 4.5);
      this.camera.position.lerp(this.cameraGoal, blend);
      this.controls.target.lerp(this.targetGoal, blend);
      if (this.camera.position.distanceTo(this.cameraGoal) < 0.015) {
        this.camera.position.copy(this.cameraGoal);
        this.controls.target.copy(this.targetGoal);
        this.cameraGoal = null;
        this.targetGoal = null;
      }
    }

    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.frameId = requestAnimationFrame(this.animate);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.frameId);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    this.scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      geometries.add(object.geometry);
      const objectMaterials = Array.isArray(object.material) ? object.material : [object.material];
      objectMaterials.forEach((material) => materials.add(material));
    });
    geometries.forEach((geometry) => geometry.dispose());
    materials.forEach((material) => material.dispose());
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
