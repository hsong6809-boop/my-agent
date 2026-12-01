import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import ChainApp from "./chain-app/ChainApp.jsx";

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <ChainApp />
  </StrictMode>,
);
