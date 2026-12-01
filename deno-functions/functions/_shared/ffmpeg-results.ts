export interface FFmpegAnalysis {
  format?: { duration?: string | number; format_name?: string };
  streams?: Array<{
    codec_type?: string;
    codec_name?: string;
    sample_rate?: string | number;
    bits_per_sample?: number;
    channels?: number;
  }>;
  lufs?: { integrated?: number; true_peak?: number; range?: number };
  spectrum?: { high_freq_cutoff?: number };
}

export interface FFmpegOutput {
  normalized_url?: string;
  normalized_lufs?: number;
  output_url?: string;
  cleaned_url?: string;
}
