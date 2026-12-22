import {
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  DirectionalLight,
  DoubleSide,
  DynamicDrawUsage,
  Mesh,
  MeshLambertMaterial,
  PCFShadowMap,
  PerspectiveCamera,
  PlaneGeometry,
  Scene,
  ShadowMaterial,
  SRGBColorSpace,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { COLS, type Paper, ROWS } from "./cloth.ts";

const FOV = 28;
const FLOOR_DEPTH = 700;

export type Sheet = { paper: Paper; mesh: Mesh; sync: () => void; dispose: () => void };

/** World units are CSS pixels on the z = 0 plane, so a flat receipt matches the page's type size. */
export const createView = (canvas: HTMLCanvasElement, context: WebGL2RenderingContext) => {
  const renderer = new WebGLRenderer({ canvas, context, alpha: true });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFShadowMap;
  const scene = new Scene();
  const camera = new PerspectiveCamera(FOV, 1, 10, 9000);

  // Lit so that paper facing the reader comes out exactly its own color.
  const direction = new Vector3(-0.42, 0.5, 0.76).normalize();
  const sun = new DirectionalLight(0xffffff, (Math.PI * 0.5) / direction.z);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.radius = 6;
  sun.shadow.bias = -0.002;
  scene.add(new AmbientLight(0xffffff, Math.PI * 0.5), sun, sun.target);

  // Only their shadows show: the page itself is the wall.
  const shade = new ShadowMaterial({ color: 0x070a2e, opacity: 0.42 });
  const plane = new PlaneGeometry(1, 1);
  const wall = new Mesh(plane, shade);
  const floor = new Mesh(plane, shade);
  floor.rotation.x = -Math.PI / 2;
  wall.receiveShadow = floor.receiveShadow = true;
  scene.add(wall, floor);

  const resize = (width: number, height: number, wallZ: number, floorY: number) => {
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.position.z = height / 2 / Math.tan((FOV * Math.PI) / 360);
    camera.updateProjectionMatrix();
    wall.scale.set(width * 1.3, height * 1.3, 1);
    wall.position.set(0, floorY + height * 0.65, wallZ - 1.5);
    floor.scale.set(width * 1.3, FLOOR_DEPTH, 1);
    floor.position.set(0, floorY - 1.5, wallZ + FLOOR_DEPTH / 2);
    const reach = Math.max(width, height) * 0.62;
    sun.position.copy(direction).multiplyScalar(reach * 2);
    Object.assign(sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 10, far: reach * 5 });
    sun.shadow.camera.updateProjectionMatrix();
  };

  const dispose = () => {
    plane.dispose();
    shade.dispose();
    sun.dispose();
    renderer.dispose();
    renderer.forceContextLoss();
  };

  return { renderer, scene, camera, resize, dispose, render: () => renderer.render(scene, camera) };
};

export type View = ReturnType<typeof createView>;

export const createTexture = (canvas: HTMLCanvasElement, { renderer }: View) => {
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return texture;
};

/** A printed face, a blank back, the cutter's teeth on both ends, and nothing of what is still in the printer. */
const paperMaterial = (map: CanvasTexture, { width, length }: Paper, end: { value: number }, torn: { value: number }) => {
  const material = new MeshLambertMaterial({ map, side: DoubleSide, alphaToCoverage: true });
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, { uSize: { value: new Vector2(width, length) }, uEnd: end, uTorn: torn });
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform vec2 uSize;\nuniform float uEnd;\nuniform float uTorn;")
      .replace(
        "#include <map_fragment>",
        `vec4 ink = texture2D( map, vMapUv );
        if ( ! gl_FrontFacing ) ink.rgb = mix( vec3( 0.86, 0.86, 0.83 ), ink.rgb, 0.05 );
        diffuseColor *= ink;
        vec2 at = vMapUv * uSize;
        float tooth = abs( fract( at.x / 12.0 ) - 0.5 ) * 14.0;
        float inside = min( at.y - tooth, uEnd - tooth * uTorn - at.y );
        diffuseColor.a *= clamp( inside / max( fwidth( inside ), 1e-4 ) + 0.5, 0.0, 1.0 );
        if ( diffuseColor.a < 0.02 ) discard;`,
      );
  };
  return material;
};

const triangles = () => {
  const list: number[] = [];
  for (let row = 0; row < ROWS - 1; row++) {
    for (let column = 0; column < COLS - 1; column++) {
      const i = row * COLS + column;
      list.push(i, i + 1, i + COLS + 1, i, i + COLS + 1, i + COLS);
    }
  }
  return list;
};

export const createSheet = (paper: Paper, map: CanvasTexture): Sheet => {
  const uv = new Float32Array(COLS * ROWS * 2);
  for (let i = 0; i < COLS * ROWS; i++) {
    uv[i * 2] = (i % COLS) / (COLS - 1);
    uv[i * 2 + 1] = Math.floor(i / COLS) / (ROWS - 1);
  }
  const position = new BufferAttribute(paper.pos, 3).setUsage(DynamicDrawUsage);
  const normal = new BufferAttribute(paper.normal, 3).setUsage(DynamicDrawUsage);
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", position);
  geometry.setAttribute("normal", normal);
  geometry.setAttribute("uv", new BufferAttribute(uv, 2));
  geometry.setIndex(triangles());

  const end = { value: 0 };
  const torn = { value: 0 };
  const material = paperMaterial(map, paper, end, torn);
  const mesh = new Mesh(geometry, material);
  mesh.castShadow = true;
  mesh.frustumCulled = false;

  const sync = () => {
    position.needsUpdate = normal.needsUpdate = true;
    // Raycasting measures it again from the new positions.
    geometry.boundingSphere = null;
    const out = Math.min(paper.rows, Math.ceil((paper.feed / paper.length) * (ROWS - 1)) + 1);
    geometry.setDrawRange(0, (out - 1) * (COLS - 1) * 6);
    end.value = paper.feed;
    torn.value = paper.torn ? 1 : 0;
    mesh.visible = paper.feed > 0;
  };
  sync();

  const dispose = () => {
    mesh.removeFromParent();
    geometry.dispose();
    material.dispose();
  };
  return { paper, mesh, sync, dispose };
};
