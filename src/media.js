import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const audioSizeLimit = 150 * 1024 * 1024;

export function audioPath(id) {
  return `recordings/${id}.wav`;
}

export function twilioRecordings({ accountSid, keySid, keySecret }, fetcher = fetch) {
  if (!/^AC[0-9a-f]{32}$/i.test(accountSid) || !keySid || !keySecret) throw new Error('Invalid Twilio media credentials');
  const base = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings`;
  const headers = { authorization: `Basic ${Buffer.from(`${keySid}:${keySecret}`).toString('base64')}` };
  return {
    async download(id) {
      const result = await fetcher(`${base}/${id}.wav?RequestedChannels=2`, {
        headers, signal: AbortSignal.timeout(120_000),
      });
      if (!result.ok || !result.body) throw new Error('Twilio recording download failed');
      const chunks = [];
      let bytes = 0;
      for await (const chunk of Readable.fromWeb(result.body)) {
        bytes += chunk.length;
        if (bytes > audioSizeLimit) throw new Error('Twilio recording exceeds supported size');
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks);
      if (data.length < 44 || data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE') {
        throw new Error('Twilio recording was not a WAV file');
      }
      return data;
    },
    async remove(id) {
      const result = await fetcher(`${base}/${id}.json`, {
        headers, method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(20_000),
      });
      if (!result.ok && result.status !== 404) throw new Error('Twilio recording cleanup failed');
    },
  };
}

export function mediaStorage(audio, transcripts) {
  const digest = (data) => createHash('sha256').update(data).digest('hex');
  const writeOptions = { resumable: false, validation: 'crc32c', preconditionOpts: { ifGenerationMatch: 0 } };

  async function describe(file) {
    try {
      const [metadata] = await file.getMetadata();
      return metadata;
    } catch (error) {
      if (error.code !== 404) throw error;
      return null;
    }
  }

  async function readVerified(bucket, path, generation, sha256) {
    const [data] = await bucket.file(path, { generation }).download({ validation: 'crc32c' });
    if (!sha256 || sha256 !== digest(data)) throw new Error('Stored recording data did not pass verification');
    return data;
  }

  return {
    async storeAudio(id, download) {
      const path = audioPath(id);
      const file = audio.file(path);
      let metadata = await describe(file);
      if (!metadata) {
        const wav = await download(id);
        const sha256 = digest(wav);
        try {
          await file.save(wav, { ...writeOptions, contentType: 'audio/wav', metadata: { metadata: { sha256 } } });
        } catch (error) {
          if (error.code !== 412) throw error;
        }
        metadata = await describe(file);
        if (!metadata || metadata.metadata?.sha256 !== sha256 || Number(metadata.size) !== wav.length) {
          throw new Error('Stored audio differs from the Twilio recording');
        }
      }
      const { generation, metadata: { sha256 } = {} } = metadata;
      await readVerified(audio, path, generation, sha256);
      return { generation: String(generation), sha256 };
    },
    async readAudio(id, object) {
      return readVerified(audio, audioPath(id), object.generation, object.sha256);
    },
    async readTranscript(id) {
      const file = transcripts.file(`transcripts/${id}.json`);
      const metadata = await describe(file);
      if (!metadata) return null;
      const data = await readVerified(transcripts, file.name, metadata.generation, metadata.metadata?.sha256);
      return JSON.parse(data);
    },
    async storeTranscript(id, transcript) {
      const data = Buffer.from(JSON.stringify(transcript));
      try {
        await transcripts.file(`transcripts/${id}.json`).save(data, {
          ...writeOptions, contentType: 'application/json', metadata: { metadata: { sha256: digest(data) } },
        });
      } catch (error) {
        if (error.code !== 412) throw error;
        return this.readTranscript(id);
      }
      return transcript;
    },
  };
}

export async function transcribeChannels(wav, transcribe) {
  const directory = await mkdtemp(join(tmpdir(), 'simplesupport-'));
  try {
    const input = join(directory, 'recording.wav');
    await writeFile(input, wav);
    const { stdout } = await execute('ffprobe', [
      '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'csv=p=0', input,
    ], { timeout: 15_000 });
    if (stdout.trim() !== '2') throw new Error('Recording does not have two channels');
    for (const [channel, name] of [[0, 'caller'], [1, 'operator']]) {
      await execute('ffmpeg', [
        '-nostdin', '-v', 'error', '-i', input, '-af', `pan=mono|c0=c${channel}`,
        '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '48k', '-f', 'segment',
        '-segment_time', '600', '-reset_timestamps', '1', join(directory, `${name}-%03d.mp3`),
      ], { timeout: 60_000 });
    }
    const files = (await readdir(directory)).sort();
    const result = {};
    for (const name of ['caller', 'operator']) {
      const chunks = files.filter((file) => file.startsWith(`${name}-`));
      if (!chunks.length) throw new Error('Empty audio channel');
      result[name] = [];
      for (const [index, file] of chunks.entries()) {
        const data = await readFile(join(directory, file));
        result[name].push({ startSeconds: index * 600, text: await transcribe(data) });
      }
    }
    return result;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
