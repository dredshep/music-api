import { describe, expect, test } from "bun:test";
import { splitByArtist, type FiledRelease, type Namesake } from "../src/domain/namesakes";

const [POP, ROCK, ALTERNATIVE, ELECTRO, FOLK, METAL, KIDS] = [132, 152, 85, 106, 466, 464, 95];
let next = 0;
const release = (title: string, year: number, label: string, genres: number[], more: Partial<FiledRelease> = {}): FiledRelease => ({ id: `${++next}:${title}`, title, date: `${year}-05-01`, label, genres, guests: [], songs: [], ...more });
const made = (mbid: string, note: string | null, ...releases: Array<[string, number]>): Namesake => ({ mbid, note, releases: releases.map(([title, year]) => ({ title, year })) });
const split = (name: string, releases: FiledRelease[], namesakes: Namesake[]) =>
  splitByArtist(name, releases, namesakes).map((group) => [group.note, group.releases.map((id) => id.replace(/^\d+:/, "")).sort()]);

describe("artists who share a name", () => {
  test("a page with many of them is taken apart, and strangers stay by themselves", () => {
    const page = [
      release("La vierge et le lion", 2014, "Chambre 404", [POP, ROCK]),
      release("Une miss s'immisce", 2016, "Chambre 404", [POP, ROCK]),
      release("Désorbitée", 2013, "Chambre 404", [POP, ROCK]),
      release("Musique Exotique #02", 2017, "La Vida Es Un Mus Discos", [ALTERNATIVE, ROCK]),
      release("Musique Exotíque #03", 2018, "La Vida Es Un Mus Discos", [ALTERNATIVE, ROCK]),
      release("Life", 2008, "Exotica", [POP, ROCK]),
      release("心が落ち着く音楽 (2)", 2023, "DN.FACTORY", [POP], { guests: ["9"] }),
      release("Exotic Chill", 2023, "DN.FACTORY", [ALTERNATIVE], { guests: ["9"] }),
    ];
    expect(split("Exotica", page, [made("a", "French duo", ["La vierge et le lion", 2014]), made("b", "hardcore punk", ["Musique Exotique #02", 2017]), made("c", "Kizomba")])).toEqual([
      ["French duo", ["Désorbitée", "La vierge et le lion", "Une miss s'immisce"]],
      ["hardcore punk", ["Musique Exotique #02", "Musique Exotíque #03"]],
      [null, ["Exotic Chill", "心が落ち着く音楽 (2)"]],
      [null, ["Life"]],
    ]);
  });

  test("a name that one artist has is never taken apart, whatever is on the page", () => {
    const page = [release("Troll", 2005, "Tabu", [METAL]), release("Songs for Children", 1985, "Somebody", [KIDS])];
    expect(splitByArtist("Lumsk", page, [made("a", null, ["Troll", 2005])])).toHaveLength(1);
    expect(splitByArtist("Lumsk", page, [])).toHaveLength(1);
  });

  test("one artist with many labels stays one artist", () => {
    const page = [
      release("Vilosophe", 2003, "Aural Music", []), release("How the World Came to an End", 2007, "Candlelight", [METAL]),
      release("Be All End All", 2015, "Debemur Morti Productions", [ALTERNATIVE, ROCK]), release("To Burn Is to Shine", 2026, "Avantgarde Music", [ALTERNATIVE]),
      release("Young Skeleton", 2020, "Aftermath Music", [ROCK]),
    ];
    expect(splitByArtist("Manes", page, [made("a", "Norwegian", ["Vilosophe", 2003], ["How the World Came to an End", 2007], ["Be All End All", 2014]), made("b", "rapper")])).toHaveLength(1);
  });

  test("the odd one out is left out: another style, another script, or decades between", () => {
    const own = [release("Lumikuuro", 2009, "kauanmusic", [METAL]), release("Sorni Nai", 2015, "Blood Music", [METAL]), release("Kaiho", 2017, "kauanmusic", [ROCK])];
    const names = [made("a", "post-rock", ["Lumikuuro", 2007], ["Sorni Nai", 2015], ["Kaiho", 2017]), made("b", "singer")];
    expect(split("Kauan", [...own, release("宿命的对决", 2025, "网易云音乐", [ELECTRO, POP])], names)).toHaveLength(2);
    expect(split("Kauan", [...own, release("Beloved One", 2016, "Infinite Bloom", [FOLK])], names)).toHaveLength(2);
    expect(split("Kauan", [...own, release("Hymns", 1985, "Old Firm", [METAL])], names)).toHaveLength(2);
    expect(split("Kauan", [...own, release("Wayhome", 2019, "Artoffact Records", [METAL])], names)).toHaveLength(1);
  });

  test("the label overrules one title that a namesake happens to have as well", () => {
    const page = [["Escape", 2022], ["Zeros", 2021], ["Dream Girl", 2025], ["Hard Times", 2023]].map(([title, year]) => release(String(title), Number(year), "Italians Do It Better", [ELECTRO]));
    expect(splitByArtist("Desire", page, [made("a", "Johnny Jewel", ["Escape", 2022], ["Zeros", 2021], ["Dream Girl", 2025]), made("b", "disco", ["Hard Times", 1982])])).toHaveLength(1);
  });

  test("a record of the same name from years later is another record", () => {
    const page = [release("Crossroads", 1990, "One", [ROCK]), release("Night Train", 1991, "One", [ROCK]), release("Blue Door", 2020, "Two", [ELECTRO]), release("Red Door", 2021, "Two", [ELECTRO])];
    const groups = split("Shared", page, [made("a", "band", ["Night Train", 1991]), made("b", "producer", ["Blue Door", 2020], ["Crossroads", 2015])]);
    expect(groups).toEqual([["band", ["Crossroads", "Night Train"]], ["producer", ["Blue Door", "Red Door"]]]);
  });
});
