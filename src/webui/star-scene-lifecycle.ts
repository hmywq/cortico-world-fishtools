import type {BufferGeometry, Group, Material, Object3D} from 'three';

/** Dispose replaced records while retaining exact persistent scene references. */
export function clearStarSceneGroup(group: Group, retained: readonly Object3D[] = []): void {
  for (const object of retained) group.remove(object);
  group.traverse(object => {
    const resource = object as Object3D & {geometry?: BufferGeometry; material?: Material | Material[]};
    resource.geometry?.dispose();
    if (Array.isArray(resource.material)) {
      for (const material of resource.material) material.dispose();
    } else {
      resource.material?.dispose();
    }
  });
  group.clear();
  for (const object of retained) group.add(object);
}
