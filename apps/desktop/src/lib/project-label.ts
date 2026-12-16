import type { Project } from "@personal-agent/shared";
export function projectLabel(p: Project, projects: Project[]) {
  const others = projects.filter((x) => x.id !== p.id && x.name === p.name);
  if (!others.length) return p.name;
  const parent = (x: Project) => x.rootPath.split("/").slice(0, -1);
  for (let n = 1; n <= parent(p).length; n++) {
    const suffix = parent(p).slice(-n).join("/");
    if (others.every((x) => parent(x).slice(-n).join("/") !== suffix)) return p.name + " · " + (suffix || "/");
  }
  return p.name + " · " + p.rootPath;
}
