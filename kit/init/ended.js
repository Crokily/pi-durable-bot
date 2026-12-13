import { mount } from "./creature.js";

// A page whose link ended: the creature, still, as on the other screens.
const slot = document.querySelector(".welcome");
if (slot) mount(slot, { still: true, pose: slot.dataset.pose || "" });
