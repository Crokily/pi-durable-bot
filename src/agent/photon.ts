import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";

let images: ReturnType<typeof createNodePhotonImages> | undefined;

export const photonImages = () => (images ??= createNodePhotonImages());
