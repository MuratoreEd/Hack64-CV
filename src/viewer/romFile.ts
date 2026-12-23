// The page's side of opening and saving ROMs through the exe (net/romFile.ts).

import {
  ROM_ID_HEADER,
  ROM_NAME_HEADER,
  ROM_OPEN_PATH,
  ROM_READY_PATH,
  ROM_SAVE_PATH,
  type RomFileStatus,
} from "../net/romFile";
import { UPDATE_HEADER } from "../net/update";

const post = (path: string, body?: Blob): Promise<Response> =>
  fetch(path, { method: "POST", headers: { [UPDATE_HEADER]: "1" }, body });
const isJson = (res: Response): boolean => res.ok && !!res.headers.get("content-type")?.includes("json");
const GONE = "the program behind this page isn't answering";

let ready = false;
/** Whether the exe is there to open ROMs. (The dev server isn't it, and
 * answers everything with its own page.) */
export const exeOpensRoms = (): boolean => ready;
void post(ROM_READY_PATH).then((res) => (ready = isJson(res)), () => {});

/** Let the user pick a ROM; null = cancelled. */
export async function openThroughExe(): Promise<{ id: number; name: string; bytes: ArrayBuffer } | null> {
  const res = await post(ROM_OPEN_PATH).catch(() => {
    throw new Error(GONE);
  });
  if (res.status === 204) return null;
  if (isJson(res)) throw new Error(((await res.json()) as RomFileStatus).error);
  if (!res.ok) throw new Error(GONE);
  return {
    id: Number(res.headers.get(ROM_ID_HEADER)),
    name: decodeURIComponent(res.headers.get(ROM_NAME_HEADER) ?? "ROM"),
    bytes: await res.arrayBuffer(),
  };
}

/** Save next to the ROM opened as `id`; returns the new file's name. */
export async function saveThroughExe(id: number, rom: Blob): Promise<string> {
  const res = await post(`${ROM_SAVE_PATH}?id=${id}`, rom).catch(() => null);
  if (!res || !isJson(res)) throw new Error(GONE);
  const { saved, error } = (await res.json()) as RomFileStatus;
  if (!saved) throw new Error(error);
  return saved;
}
