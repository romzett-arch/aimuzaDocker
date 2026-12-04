
export interface CheckStep {
  id: string;
  name: string;
  database: string;
  status: 'pending' | 'checking' | 'done' | 'error';
  result?: {
    found: boolean;
    matches?: Array<{
      title: string;
      artist: string;
      similarity: number;
      source: string;
    }>;
  };
}



