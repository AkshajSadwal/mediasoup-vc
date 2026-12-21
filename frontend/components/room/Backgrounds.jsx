import { useEffect, useRef, useState } from "react";
import { imagesFor, prepareBackground } from "./hooks/backgroundImages";

function ImageOption({ image, effects, remove, approved }) {
  const preview = useRef(null);
  useEffect(() => {
    const url = URL.createObjectURL(image.blob);
    const element = preview.current;
    element.style.backgroundImage = `url("${url}")`;
    return () => {
      element.style.backgroundImage = "";
      URL.revokeObjectURL(url);
    };
  }, [image.blob]);
  return <div className="meeting-inline">
    <span ref={preview} aria-hidden="true" className="h-11 w-[72px] shrink-0 rounded bg-cover bg-center" />
    <button disabled={effects.loading || !approved} aria-pressed={effects.id === image.id} onClick={() => effects.choose("image", image)}>{image.name}</button>
    <button disabled={effects.loading} onClick={() => remove(image)}>Delete</button>
  </div>;
}

export default function Backgrounds({ effects, userId }) {
  const [images, setImages] = useState([]);
  const [approved, setApproved] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    if (userId) imagesFor(userId).then((result) => { if (active) setImages(result); })
      .catch(() => { if (active) setFeedback("This browser could not open custom background storage."); });
    return () => { active = false; };
  }, [userId]);
  const add = async (event) => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    setBusy(true);
    try {
      const blob = await prepareBackground(file);
      setImages(await imagesFor(userId, "add", { name: file.name.slice(0, 90), blob }));
      setFeedback("");
    } catch (error) { setFeedback(error.message || "The custom background could not be saved."); }
    finally { setBusy(false); }
  };
  const remove = async (image) => {
    try {
      if (effects.id === image.id) await effects.choose("raw");
      setImages(await imagesFor(userId, "delete", image.id));
      setFeedback("");
    } catch (error) { setFeedback(error.message || "Could not delete this image."); }
  };
  return <section className="meeting-tool">
    <p>Effects load code and a model from jsDelivr and Google Cloud Storage. Camera frames and custom images are processed in this browser.</p>
    <label className="meeting-inline"><input type="checkbox" checked={approved || effects.mode !== "raw"} onChange={(event) => {
      setApproved(event.target.checked);
      if (!event.target.checked) void effects.choose("raw");
    }} /> Allow these downloads for camera effects</label>
    <div className="meeting-inline">
      <button disabled={effects.loading} aria-pressed={effects.mode === "raw"} onClick={() => effects.choose("raw")}>Raw camera</button>
      <button disabled={effects.loading || !(approved || effects.mode !== "raw")} aria-pressed={effects.mode === "blur"} onClick={() => effects.choose("blur")}>Blur background</button>
    </div>
    {effects.loading && <p role="status">Loading camera effects…</p>}
    <p>Preview effects on your camera tile. Custom images stay in this browser for your account.</p>
    {images.map((image) => <ImageOption key={image.id} image={image} effects={effects} remove={remove} approved={approved || effects.mode !== "raw"} />)}
    <label className="grid">Add JPEG, PNG or WebP · 10 MB maximum
      <input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy || !userId || images.length >= 5} onChange={add} />
    </label>
    {images.length >= 5 && <p>Delete a background to add another.</p>}
    {feedback && <p role="status">{feedback}</p>}
  </section>;
}
