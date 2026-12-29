import React from "react";
import ReactDOM from "react-dom/client";
import { SurfApp } from "./coast/SurfApp";
import "./coast/coast.css";
import { startTelemetry } from "./telemetry";

startTelemetry();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <SurfApp />
  </React.StrictMode>
);

