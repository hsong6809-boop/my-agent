import "./pelican.css";
import { PelicanScene, type ViewName } from "./pelican-scene";

function required<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing element: ${selector}`);
  return element;
}

const container = required<HTMLDivElement>("#scene");
const loading = required<HTMLDivElement>("#loading");
const errorPanel = required<HTMLDivElement>("#error");
const playButton = required<HTMLButtonElement>("#play-button");
const playLabel = required<HTMLSpanElement>("#play-label");
const speedInput = required<HTMLInputElement>("#speed-input");
const speedOutput = required<HTMLOutputElement>("#speed-output");
const speedReadout = required<HTMLElement>("#speed-readout");
const rideStatus = required<HTMLSpanElement>("#ride-status");
const liveDot = required<HTMLElement>("#live-dot");
const resetButton = required<HTMLButtonElement>("#reset-button");
const viewButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-view]"));

let scene: PelicanScene | undefined;
let playing = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
let speed = 1;

try {
  scene = new PelicanScene(container);
} catch (error) {
  console.error(error);
  loading.classList.add("is-hidden");
  errorPanel.hidden = false;
}

function updatePlayback() {
  playButton.classList.toggle("is-paused", !playing);
  playButton.setAttribute("aria-label", playing ? "暂停动画" : "播放动画");
  playLabel.textContent = playing ? "暂停" : "播放";
  rideStatus.textContent = playing ? "正在兜风" : "休息一下";
  liveDot.classList.toggle("paused", !playing);
  scene?.setPlaying(playing);
}

function updateSpeed() {
  speed = Number(speedInput.value);
  speedOutput.value = `${speed.toFixed(1)}×`;
  speedReadout.innerHTML = `${Math.round(24 * speed)}<small> km/h</small>`;
  const progress = ((speed - Number(speedInput.min)) / (Number(speedInput.max) - Number(speedInput.min))) * 100;
  speedInput.style.background = `linear-gradient(90deg, #ee765f 0%, #ee765f ${progress}%, rgba(50, 98, 98, 0.16) ${progress}%)`;
  scene?.setSpeed(speed);
}

function selectView(view: ViewName) {
  viewButtons.forEach((button) => button.classList.toggle("active", button.dataset.view === view));
  scene?.setView(view);
}

playButton.addEventListener("click", () => {
  playing = !playing;
  updatePlayback();
});

speedInput.addEventListener("input", updateSpeed);

viewButtons.forEach((button) => {
  button.addEventListener("click", () => selectView(button.dataset.view as ViewName));
});

resetButton.addEventListener("click", () => selectView("front"));

window.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement | null;
  if (target?.matches("input, button, textarea, select")) return;
  if (event.code === "Space") {
    event.preventDefault();
    playing = !playing;
    updatePlayback();
  }
  if (event.key.toLowerCase() === "r") selectView("front");
});

window.addEventListener("beforeunload", () => scene?.dispose());

updatePlayback();
updateSpeed();
requestAnimationFrame(() => loading.classList.add("is-hidden"));
