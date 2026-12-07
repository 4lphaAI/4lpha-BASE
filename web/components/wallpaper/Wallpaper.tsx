'use client';

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { imageFor, original, prepareUpload, readSetting, storageKey, wallpapers, type Choice, type WallpaperSetting } from './preferences';
import './wallpaper.css';

const OpenPicker = createContext<(() => void) | null>(null);

function PictureIcon() {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9" r="1.5"/><path d="m4 17 5-5 4 4 3-3 5 5"/>
  </svg>;
}

export function WallpaperButton() {
  const open = useContext(OpenPicker);
  return <button className="fl-iconbtn fl-iconbtn--bordered wallpaper-trigger" type="button" aria-label="Change wallpaper" title="Change wallpaper" aria-haspopup="dialog" onClick={() => open?.()}><PictureIcon/></button>;
}

export function WallpaperProvider({ children }: { children: ReactNode }) {
  const [saved, setSaved] = useState<WallpaperSetting>(original);
  const [draft, setDraft] = useState<WallpaperSetting | null>(null);
  useEffect(() => {
    function restore() {
      try { setSaved(readSetting(localStorage.getItem(storageKey))); } catch { setSaved(original); }
    }
    restore();
    function sync(event: StorageEvent) { if (event.key === storageKey || event.key === null) restore(); }
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const url = imageFor(draft ?? saved);
  function confirm(value: WallpaperSetting) {
    localStorage.setItem(storageKey, JSON.stringify(value));
    setSaved(value);
    setDraft(null);
  }
  return <OpenPicker.Provider value={() => setDraft(saved)}>
    <div className="wallpaper-shell" data-wallpaper={url ? 'on' : undefined}>
      {url && <div aria-hidden="true" className="wallpaper-backdrop" style={{backgroundImage:'linear-gradient(rgb(10 14 18 / 67%), rgb(10 14 18 / 74%)), url("'+url+'")'}}/>}
      {children}
    </div>
    {draft && <Picker value={draft} preview={setDraft} close={() => setDraft(null)} confirm={confirm}/>}
  </OpenPicker.Provider>;
}

function Picker({ value, preview, close, confirm }: {
  value: WallpaperSetting; preview(v: WallpaperSetting): void; close(): void; confirm(v: WallpaperSetting): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  useEffect(() => {
    const node=dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  function choose(choice: Choice) {
    request.current++;
    setBusy(false); setError(''); preview({...value, choice});
  }
  async function uploadFile(file: File) {
    const token=++request.current;
    setBusy(true); setError('');
    try {
      const custom=await prepareUpload(file);
      if (dialog.current?.open && request.current===token) preview({choice:'custom',custom});
    } catch(reason) {
      if(dialog.current?.open && request.current===token) setError(reason instanceof Error ? reason.message : 'Could not open image.');
    } finally { if(dialog.current?.open && request.current===token) setBusy(false); }
  }
  function item(id: Choice, label: string, src?: string) {
    return <button key={id} type="button" className="wallpaper-option" aria-label={label} aria-pressed={value.choice===id} onClick={() => choose(id)}>
      {src ? <img src={src} alt="" draggable={false}/> : <span className="wallpaper-default-swatch"/>}
      {!src && <span className="wallpaper-option-label">{label}</span>}
      {value.choice===id && <span className="wallpaper-check" aria-hidden="true">✓</span>}
    </button>;
  }
  return <dialog ref={dialog} className="wallpaper-dialog" aria-labelledby="wallpaper-title"
    onCancel={e=>{e.preventDefault();close();}} onClick={e=>{if(e.target===e.currentTarget)close();}}>
    <div className="wallpaper-picker">
      <header><h2 id="wallpaper-title">Wallpaper</h2><button type="button" aria-label="Close wallpaper settings" className="fl-iconbtn" onClick={close}>✕</button></header>
      <div className="wallpaper-options">
        <div className="wallpaper-grid wallpaper-personal">
          {item('default','Default')}
          {value.custom && item('custom','Your image',value.custom)}
          <button type="button" className="wallpaper-upload" onClick={()=>upload.current?.click()}><PictureIcon/><strong>Upload image</strong><small>JPG, PNG, WebP or AVIF<br/>1280 × 720 minimum · up to 20 MB</small></button>
          <input ref={upload} type="file" hidden accept="image/jpeg,image/png,image/webp,image/avif" onChange={e=>{const file=e.target.files?.[0];e.target.value='';if(file)void uploadFile(file);}}/>
        </div>
        <h3>Sigma collection</h3>
        <div className="wallpaper-grid">{wallpapers.map((id,i)=>item(id,'Wallpaper '+(i+1),'/design/wallpapers/thumbs/'+id+'.webp'))}</div>
      </div>
      <footer><span role="status">{error || (busy?'Preparing image…':'')}</span><button className="fl-btn fl-btn--secondary fl-btn--sm" type="button" onClick={close}>Cancel</button>
        <button className="fl-btn fl-btn--primary fl-btn--sm" type="button" disabled={busy} onClick={()=>{try{confirm(value);}catch{setError('Could not save this wallpaper in this browser.');}}}>Confirm</button></footer>
    </div>
  </dialog>;
}
