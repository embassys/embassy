import { App } from "@modelcontextprotocol/ext-apps";
import { render } from "preact";

import { brandName } from "./brand.ts";
import { Card } from "./Card.tsx";
import { CardController } from "./controller.ts";

const controller = new CardController(new App({ name: `${brandName()} request`, version: "2.0.0" }, {}, { autoResize: true }));
render(<Card controller={controller} />, document.body);
controller.start();
