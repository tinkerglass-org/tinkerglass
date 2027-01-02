/* bands — standard analog FPV frequency bands (generated from contract). */
#ifndef ANALOG_BANDS_H
#define ANALOG_BANDS_H

#define ANALOG_BANDS     6
#define ANALOG_CHANNELS  8
#define ANALOG_COMMON    5
#define ANALOG_RADIO_MIN 5645
#define ANALOG_RADIO_MAX 5945
#define ANALOG_SCAN_MIN  5645
#define ANALOG_SCAN_MAX  5945

static const char ANALOG_BAND_LETTER[ANALOG_BANDS] = {
    'A', 'B', 'E', 'F', 'R', 'L'
};

static const char *analog_band_name(int i) {
    static const char *n[] = { "Band A", "Band B", "Band E", "FatShark", "Raceband", "LowRace" };
    return (i >= 0 && i < ANALOG_BANDS) ? n[i] : "?";
}

static const int ANALOG_MHZ[ANALOG_BANDS][ANALOG_CHANNELS] = {
    { 5865, 5845, 5825, 5805, 5785, 5765, 5745, 5725 },
    { 5733, 5752, 5771, 5790, 5809, 5828, 5847, 5866 },
    { 5705, 5685, 5665, 5645, 5885, 5905, 5925, 5945 },
    { 5740, 5760, 5780, 5800, 5820, 5840, 5860, 5880 },
    { 5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917 },
    { 5362, 5399, 5436, 5473, 5510, 5547, 5584, 5621 },
};

static inline int analog_band_index(int letter) {
    for (int i = 0; i < ANALOG_BANDS; i++)
        if (ANALOG_BAND_LETTER[i] == letter) return i;
    return -1;
}

static inline int analog_tunable(int band, int ch) {
    return band >= 0 && band < ANALOG_BANDS && ch >= 0 && ch < ANALOG_CHANNELS;
}

#endif
