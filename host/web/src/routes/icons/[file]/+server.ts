// The app icons (lib/pwa.ts draws them), prerendered to <base>/icons/<file>.
import { error } from "@sveltejs/kit";
import { iconPng, ICONS } from "#web/pwa.ts";
import { SOURCE } from "#web/site.ts";
import type { EntryGenerator, RequestHandler } from "./$types";

export const prerender = true;
export const entries: EntryGenerator = () => ICONS.map((i) => ({ file: i.file }));

export const GET: RequestHandler = ({ params }) => {
  const icon = ICONS.find((i) => i.file === params.file);
  if (!icon) error(404, "no such icon");
  return new Response(iconPng(icon, SOURCE === "preview"), { headers: { "content-type": "image/png" } });
};
