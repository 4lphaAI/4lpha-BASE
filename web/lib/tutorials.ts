/* Tutorial video links, operator-supplied 2026-09-09.

   One source of truth for both surfaces that link out to them: the header's
   "Tutorial" nav item (the whole playlist) and the per-agent "Tutorial Videos"
   link on the deploy screen. The keys match `GUIDE_LINKS` in
   `components/screens/DeployAgentScreen.tsx`, so `id` indexes both records —
   note the deploy screen calls the lending agent `health` and the trading agent
   `trading`, which is why those two keys do not read as their product names.

   URLs are stored exactly as the operator gave them, `si=` share parameters
   included; the only edit would be a silent one, and a link that differs from
   what was handed over is a link nobody can verify. */

/* Replaced 2026-10-09 (operator) by the TradFi playlist; the deploy screen
   also links it while the trading agent's TradFi model is selected. */
/* Replaced 2026-12-04 (operator) by the Base playlist. */
export const TUTORIAL_PLAYLIST =
  "https://youtube.com/playlist?list=PLHyczjGSupBo&si=trQZpikCQzEWj11I";

export const TUTORIAL_LINKS = {
  grid: "https://youtu.be/ks5QGkZJPMI?si=eZrPpGhDQS2l3Jsc",
  trading: "https://youtu.be/Y1jobkuKXH8?si=abHJClYnCnZ30rys",
  lp: "https://youtu.be/1uIeKGeg1no?si=WnNGoAryx3VNMxLR",
  health: "https://youtu.be/I7wxbKY0-ac?si=ddjQBC7IBw0qpfSC",
} as const;

export type TutorialKind = keyof typeof TUTORIAL_LINKS;

/* The Base Trading modes' own videos, operator-supplied 2026-12-04, keyed by the Deploy form's `tradfiMode`. AI Trade has
   none yet and links the playlist. */
export const TRADFI_TUTORIALS: Readonly<Record<string, string>> = {
  sched: "https://youtu.be/ahHDougFSRk?si=v2RrSXldWLQGzYJQ",
  smart: "https://youtu.be/NFK5VT1KLGs?si=gdq-VpxL3pJ86u8t",
  dca: "https://youtu.be/y4HEq500Tjs?si=NnmJrX-mB9YrNNI2",
};
