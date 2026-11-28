import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { DocumentEntity } from './document.entity';

@Entity('document_chunks')
export class DocumentChunkEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar' })
  documentId!: string;

  @ManyToOne(() => DocumentEntity, (doc) => doc.chunks, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'documentId' })
  document!: DocumentEntity;

  @Column({ type: 'integer' })
  chunkIndex!: number;

  @Column({ type: 'varchar', length: 100, default: 'Sección 1' })
  sectionRef!: string;

  @Column({ type: 'text' })
  content!: string;

  // Vector de embedding serializado (OpenAI text-embedding-3-small) o null en modo local
  @Column({ type: 'text', nullable: true })
  embeddingJson!: string | null;
}
