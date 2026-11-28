import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { ProjectEntity } from './project.entity';

@Entity('activity_logs')
export class ActivityLogEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar' })
  projectId!: string;

  @ManyToOne(() => ProjectEntity, (p) => p.activities, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'projectId' })
  project!: ProjectEntity;

  // 'USER' | 'ASSISTANT' | 'INTEGRATION'
  @Column({ type: 'varchar', length: 30, default: 'ASSISTANT' })
  actorType!: string;

  @Column({ type: 'varchar', length: 180 })
  title!: string;

  @Column({ type: 'text' })
  description!: string;

  // Trazabilidad técnica opcional (para auditoría, oculta al usuario no técnico)
  @Column({ type: 'text', nullable: true })
  technicalDetailJson!: string | null;

  @CreateDateColumn()
  createdAt!: Date;
}
