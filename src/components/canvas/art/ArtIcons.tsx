import { createIcon } from "../../Icons";

export const IconBrush = createIcon(<><path d="M9 13 18.9 3.1a1.5 1.5 0 0 1 2.1 2.1L11.1 15"/><path d="M3 21c4-2 .7-5.7 4.2-7.5a3.5 3.5 0 0 1 4 5.6C9.7 20.7 6.4 21 3 21Z"/></>);
export const IconEraser = createIcon(<><path d="m4 16 10-12a2 2 0 0 1 3-.2l4 3.6a2 2 0 0 1 0 3L12 21H8l-4-3a1.7 1.7 0 0 1 0-2Z"/><path d="m8 11 8 7M11 21h10"/></>);
export const IconPixel = createIcon(<path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h-3zM18 18h3v3h-3z"/>);
export const IconSplit = createIcon(<><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12 2v20M5 15l3-3 2 2M15 12l2-2 4 4"/></>);
export const IconWand = createIcon(<><path d="M3 19 14 8l3 3L6 22zM11 11l3 3M18 2v5m-2.5-2.5h5M6 4v5M3.5 6.5h5M19 15v4m-2-2h4"/></>);
export const IconFlip = createIcon(<path d="M12 3v18M8 6v12H2zM16 6v12h6z"/>);
export const IconSpin = createIcon(<><path d="M21 10A9 9 0 0 0 6 5L3 8m0-5v5h5"/><rect x="6" y="12" width="12" height="8" rx="1"/></>);
export const IconCenter = createIcon(<><path d="M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5"/><rect x="8" y="9" width="8" height="6" rx=".5"/></>);

/** Linework for the two launch controls. No sample artwork is inserted into the board. */
export function CanvasLaunchMark({ volume }: { volume?: boolean }) {
  return <svg aria-hidden="true" width="110" height="68" viewBox="0 0 110 68" fill="none" stroke="currentColor"
    strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    {volume ? <>
      <g opacity=".32"><path d="m10 41 45 24 45-24-45-22ZM20 47l44-24m22 25L41 24M34 54l45-24M74 55 29 31M54 2v63" strokeDasharray="2 3"/></g>
      <path d="m30 17 25-13 25 13-25 13Z" fill="currentColor" fillOpacity=".22"/>
      <path d="M30 17v28l25 14V30Z" fill="currentColor" fillOpacity=".1"/>
      <path d="M80 17v28L55 59V30Z" fill="currentColor" fillOpacity=".28"/>
      <path d="m42.5 10.5 25 13v28.3M67.5 10.5l-25 13v28.3M30 31l25 14 25-14" opacity=".55"/>
      <g strokeWidth="2.5"><path d="M29 17h2m48 0h2M54 30h2m-2 29h2"/></g>
    </> : <>
      <rect x="19" y="11" width="62" height="45" rx="5" transform="rotate(-8 50 34)" fill="currentColor" fillOpacity=".04" opacity=".47"/>
      <rect x="27" y="10" width="62" height="46" rx="5" fill="var(--surface-2)"/>
      <circle cx="68" cy="23" r="5" fill="currentColor" fillOpacity=".32"/>
      <path d="M27 44 44 25l24 31H32a5 5 0 0 1-5-5Z" fill="currentColor" fillOpacity=".19"/>
      <path d="M56 41 64 33l18 23H68" fill="currentColor" fillOpacity=".12"/>
      <path d="m70 55 4.5-9.5 21-21.5a3 3 0 1 1 4.5 4L79 50Z" fill="var(--surface-2)" strokeWidth="2"/>
      <path d="m75 46 4 4m12-21 4 4M15 24h8m-4-4v8M9 39h4m-2-2v4"/>
    </>}
  </svg>;
}
