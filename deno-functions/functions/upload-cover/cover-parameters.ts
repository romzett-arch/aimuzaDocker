const STYLE_CHAR_LIMIT = 1000;
const PROMPT_CHAR_LIMIT = 5000;
const NON_CUSTOM_PROMPT_LIMIT = 500;
const TITLE_CHAR_LIMIT = 100;

const artistToStyleMap: Record<string, string> = {
  "Drake": "moody trap hip-hop with melodic hooks",
  "The Weeknd": "dark synth-pop R&B with falsetto vocals",
  "Taylor Swift": "catchy pop-country with storytelling lyrics",
  "Ed Sheeran": "acoustic pop folk with romantic themes",
  "Billie Eilish": "dark minimalist pop with whispered vocals",
  "Ariana Grande": "powerful pop R&B with high vocals",
  "Dua Lipa": "disco-influenced dance pop",
  "Bad Bunny": "reggaeton latin trap with urban beats",
  "Post Malone": "melodic hip-hop rock fusion",
  "Kendrick Lamar": "conscious lyrical hip-hop",
  "Beyoncé": "powerful R&B pop with soulful vocals",
  "BTS": "K-pop with dynamic choreography vibes",
  "Harry Styles": "70s inspired soft rock pop",
  "Doja Cat": "playful rap-pop with catchy hooks",
  "SZA": "neo-soul R&B with vulnerable lyrics",
  "Travis Scott": "atmospheric auto-tune trap",
  "Olivia Rodrigo": "emotional pop-rock with teen angst",
  "Lana Del Rey": "cinematic dreamy baroque pop",
  "Kanye West": "experimental hip-hop with gospel influences",
  "Bruno Mars": "funk pop with retro grooves",
  "Adele": "powerful ballads with soulful vocals",
  "Rihanna": "dancehall-influenced pop R&B",
  "Justin Bieber": "pop R&B with tropical influences",
  "Lady Gaga": "theatrical electro-pop",
  "Shakira": "latin pop with world music fusion",
  "Coldplay": "anthemic alternative rock with atmospheric synths",
  "Imagine Dragons": "arena rock with electronic elements",
  "Twenty One Pilots": "alternative hip-hop with electronic elements",
  "Maroon 5": "pop rock with funky grooves",
  "OneRepublic": "orchestral pop rock with uplifting themes",
};

function convertArtistToStyle(artistName: string): string {
  if (artistToStyleMap[artistName]) {
    return artistToStyleMap[artistName];
  }
  const lowerName = artistName.toLowerCase();
  for (const [artist, style] of Object.entries(artistToStyleMap)) {
    if (artist.toLowerCase() === lowerName) {
      return style;
    }
  }
  return "contemporary pop with modern production";
}

export function cleanStyleForSuno(style: string): string {
  if (!style) return "";

  let cleanedStyle = style;
  for (const artistName of Object.keys(artistToStyleMap)) {
    const regex = new RegExp(`${artistName}\\s*style`, "gi");
    if (regex.test(cleanedStyle)) {
      cleanedStyle = cleanedStyle.replace(regex, convertArtistToStyle(artistName));
    }
    const standaloneRegex = new RegExp(`\\b${artistName}\\b`, "gi");
    if (standaloneRegex.test(cleanedStyle)) {
      cleanedStyle = cleanedStyle.replace(standaloneRegex, convertArtistToStyle(artistName));
    }
  }

  cleanedStyle = cleanedStyle.replace(/,\s*,/g, ",").replace(/\s+/g, " ").trim();
  return cleanedStyle;
}

type CoverParameters = {
  sourceAudioUrl: string;
  cleanedStyle: string;
  callBackUrl: string;
  prompt?: string;
  title?: string;
  instrumental?: boolean;
  customMode?: boolean;
};

export function buildCoverPayload({
  sourceAudioUrl,
  cleanedStyle,
  callBackUrl,
  prompt,
  title,
  instrumental,
  customMode: rawCustomMode,
}: CoverParameters): Record<string, unknown> {
  const hasLyrics = !!prompt && prompt.trim().length > 0;
  const hasStyle = !!cleanedStyle && cleanedStyle.trim().length > 0;
  const useCustomMode = rawCustomMode !== undefined ? rawCustomMode : (hasLyrics || hasStyle);

  const sunoPayload: Record<string, unknown> = {
    uploadUrl: sourceAudioUrl,
    customMode: useCustomMode,
    instrumental: instrumental || false,
    model: "V5",
    callBackUrl,
  };

  if (useCustomMode) {
    if (!instrumental && hasLyrics) {
      sunoPayload.prompt = prompt.slice(0, PROMPT_CHAR_LIMIT);
    }

    let finalStyle = cleanedStyle || "pop";
    if (finalStyle.length > STYLE_CHAR_LIMIT) {
      const parts = finalStyle.split(", ");
      let truncated = "";
      for (const part of parts) {
        if ((truncated + ", " + part).length <= STYLE_CHAR_LIMIT) {
          truncated = truncated ? truncated + ", " + part : part;
        } else break;
      }
      finalStyle = truncated || finalStyle.slice(0, STYLE_CHAR_LIMIT);
    }
    sunoPayload.style = finalStyle;
    sunoPayload.title = (title || "Untitled").slice(0, TITLE_CHAR_LIMIT);
  } else {
    if (prompt) sunoPayload.prompt = prompt.slice(0, NON_CUSTOM_PROMPT_LIMIT);
  }

  return sunoPayload;
}
