import { reviewModel } from "./reviewModel";
self.onmessage = ({ data }) => self.postMessage(reviewModel(data));
