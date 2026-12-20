import { mount } from "./creature.js";
import { languageMenu } from "./language.js";
import { app, facts } from "./ui.js";

app.before(languageMenu());

// A page whose link ended: the creature, still, as on the other screens.
const slot = document.querySelector(".welcome");
if (slot) mount(slot, { still: true, pose: slot.dataset.pose || "" });
if (facts.wait) import("./wait.js");
