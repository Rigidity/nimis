import { describe, expect, it } from "vitest";
import { localImageSource } from "./localLink";

describe("local chat image paths", () => {
  it.each([
    ["~/Documents/pic%20one.PNG", "home", "/Documents/pic one.PNG"],
    ["file:///Users/me/x%23y.jpg", "absolute", "/Users/me/x#y.jpg"],
    ["/Users/me/%2520.jpeg", "absolute", "/Users/me/%20.jpeg"],
    ["./src/tile.webp", "thread", "/src/tile.webp"],
    ["tile.gif", "thread", "/tile.gif"],
    // Reading these says why they don't show.
    ["/x.svg", "absolute", "/x.svg"],
    ["file:///a.txt", "absolute", "/a.txt"],
  ])("classifies %s and decodes once", (src, base, path) => {
    expect(localImageSource(src)).toEqual({ base, path });
  });

  it.each([null, {}, "file://host/file.png", "//host/x.png", "https://host/x.png", "http://host/x.png", "data:image/png,x.png",
    "javascript:img.png", "blob:x.png", "a.png?x.png", "../x.png", "~/../x.png",
    "/a/%2e./x.png", "file:///a/../x.png", "%2fetc/x.png", "a%00.png", "x%5cy.png", "a%.png",
  ])("refuses %j", (src) => expect(localImageSource(src)).toBeNull());
});
