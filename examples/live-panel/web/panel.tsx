import { useState } from "react";
import "./panel.css";

export default function Greeting({ config, call }) {
  const [result, setResult] = useState("");
  return <div className="live-greeting">
    <strong>{config.greeting}</strong>
    <button onClick={async () => {
      try { setResult(await call("greet")); } catch (error) { setResult(String(error)); }
    }}>Run plugin</button>
    <output>{result}</output>
  </div>;
}
